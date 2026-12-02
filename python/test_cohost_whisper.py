"""Actual Whisper input guard exercised with real WAV files and a fake engine."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import wave

import whisper_file


class CohostWhisperTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='cohost-whisper-')
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)

    def wav(self, rate=48000, duration=0.1, channels=1, width=2, frames=None, name='input.wav'):
        path = self.directory / name
        frames = round(rate * duration) if frames is None else frames
        with wave.open(str(path), 'wb') as handle:
            handle.setnchannels(channels)
            handle.setsampwidth(width)
            handle.setframerate(rate)
            handle.writeframes(b'\0' * frames * channels * width)
        return path

    def engine(self, text=' Hello Buff. '):
        engine = Mock()
        engine.transcribe.return_value = (
            iter([SimpleNamespace(text=text, start=0.02, end=0.08)]), SimpleNamespace()
        )
        return engine

    def test_capture_whitelist_reaches_engine_with_resolved_actual_wav_path(self):
        expected = (16000, 22050, 24000, 32000, 44100, 48000, 96000)
        self.assertEqual(whisper_file.CAPTURE_SAMPLE_RATES, expected)
        (self.directory / 'nested').mkdir()
        for rate in expected:
            with self.subTest(rate=rate):
                path = self.wav(rate=rate, name=f'capture-{rate}.wav')
                engine = self.engine()
                result = whisper_file.transcribe(engine, str(self.directory / 'nested' / '..' / path.name))
                engine.transcribe.assert_called_once_with(
                    str(path.resolve()), language='en', beam_size=1, vad_filter=True
                )
                with wave.open(str(path), 'rb') as handle:
                    self.assertEqual(handle.getframerate(), rate)
                self.assertEqual(result, dict(text='Hello Buff.', final=True, source='OFFLINE_WAV',
                                             vad_start_ms=20, vad_end_ms=80))

    def test_unsupported_capture_rates_never_reach_engine(self):
        for rate in (8000, 11025, 88200):
            with self.subTest(rate=rate):
                engine = self.engine()
                with self.assertRaisesRegex(ValueError, 'supported microphone sample rate'):
                    whisper_file.transcribe(engine, self.wav(rate=rate))
                engine.transcribe.assert_not_called()

    def test_stereo_and_non_pcm16_widths_never_reach_engine(self):
        for channels, width in ((2, 2), (1, 1), (1, 3), (1, 4)):
            with self.subTest(channels=channels, width=width):
                engine = self.engine()
                with self.assertRaisesRegex(ValueError, 'PCM16 mono'):
                    whisper_file.transcribe(engine, self.wav(channels=channels, width=width))
                engine.transcribe.assert_not_called()

    def test_three_megabyte_size_guard_remains_strict(self):
        frames = (3_000_000 - 44) // 2
        allowed = self.wav(rate=96000, frames=frames)
        self.assertEqual(allowed.stat().st_size, 3_000_000)
        engine = self.engine()
        self.assertTrue(whisper_file.transcribe(engine, allowed)['final'])
        oversized = self.wav(rate=96000, frames=frames + 1)
        self.assertEqual(oversized.stat().st_size, 3_000_002)
        engine = self.engine()
        with self.assertRaisesRegex(ValueError, 'exceeds 3 MB'):
            whisper_file.transcribe(engine, oversized)
        engine.transcribe.assert_not_called()

    def test_existing_thirty_second_single_recording_limit_is_preserved(self):
        # Cohost HTTP ingestion has its additional 15 s limit. The resident
        # worker also serves the unchanged, bounded single-recording feature.
        for duration in (0, 30.001):
            with self.subTest(duration=duration):
                engine = self.engine()
                with self.assertRaisesRegex(ValueError, 'at most 30 seconds'):
                    whisper_file.transcribe(engine, self.wav(rate=16000, duration=duration))
                engine.transcribe.assert_not_called()
        engine = self.engine()
        self.assertTrue(whisper_file.transcribe(engine, self.wav(rate=16000, duration=30))['final'])

    def test_transcript_length_limit_is_unchanged(self):
        engine = self.engine('x' * 1001)
        with self.assertRaisesRegex(ValueError, 'Transcript exceeds test budget'):
            whisper_file.transcribe(engine, self.wav(rate=44100))

    def test_worker_sanitizes_private_engine_failure_and_remains_available(self):
        model = self.directory / 'fake-model'
        model.mkdir()
        (model / 'model.bin').write_bytes(b'fake test engine')
        audio = self.wav(rate=44100)
        engine = Mock()
        secret = 'PRIVATE-FAILED-TRANSCRIPT-' + str(audio)
        engine.transcribe.side_effect = [RuntimeError(secret),
            (iter([SimpleNamespace(text='Recovered.', start=0, end=0.1)]), SimpleNamespace())]
        factory = Mock(return_value=engine)
        requests = [dict(type='TRANSCRIBE', id='one', audioPath=str(audio)),
                    dict(type='TRANSCRIBE', id='two', audioPath=str(audio)), dict(type='SHUTDOWN')]
        stdin = SimpleNamespace(buffer=io.BytesIO(
            ''.join(json.dumps(request) + '\n' for request in requests).encode()))
        stdout = io.StringIO()
        with patch.object(sys, 'argv', ['whisper_file.py', '--model', str(model), '--serve']), \
                patch.object(sys, 'stdin', stdin), patch.object(sys, 'stdout', stdout), \
                patch.dict(sys.modules, {'faster_whisper': SimpleNamespace(WhisperModel=factory)}), \
                patch.dict(os.environ):
            whisper_file.main()
        lines = stdout.getvalue().splitlines()
        self.assertEqual(len(lines), 3)
        messages = [json.loads(line.removeprefix('LIVE_WHISPER ')) for line in lines]
        self.assertEqual(messages[0], {'type': 'READY'})
        self.assertEqual(messages[1], {'type': 'RESULT', 'id': 'one',
            'error': 'Local Whisper failed; check the test WAV'})
        self.assertEqual(messages[2]['id'], 'two')
        self.assertEqual(messages[2]['result']['text'], 'Recovered.')
        self.assertNotIn(secret, stdout.getvalue())
        self.assertNotIn(str(audio), stdout.getvalue())
        factory.assert_called_once_with(str(model.resolve()), device='cpu', compute_type='int8',
                                       local_files_only=True, cpu_threads=4)
        self.assertEqual(engine.transcribe.call_count, 2)


if __name__ == '__main__':
    unittest.main()
