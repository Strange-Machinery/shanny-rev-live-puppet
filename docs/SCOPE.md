# SCOPE — Build with AI. Prove it works. Pass it on.

**An independent teaching method by StankGPT (Strange Machinery)**  
**Public introduction • October 31, 2026 • Based on SCOPE Mobile v1.0 (October 9, 2026)**

> **The goal isn't to make someone type better prompts. It's to help them turn their own idea into something that works, recognize what doesn't, and know how to continue.**

SCOPE grew out of years of building object-oriented software, teaching MOO administrators and builders, and helping creative people work with technical systems—even when they do not own a computer. It is meant for programmers, storytellers, game creators, and learners without an architecture background.

It separates **intent**, **code or media produced**, **execution**, **verification**, and **human acceptance**. An AI-generated file is not automatically a working project; a passing test for one component is not proof that an entire production system is ready.

## The five-stage SCOPE loop

| Stage | The question to ask | What to keep |
| --- | --- | --- |
| **S — Survey** | What already exists, and what are the actual constraints? | A factual inventory: tools, source, rights, hardware, cost, and unknowns |
| **C — Compare** | Which available approach best fits the goal? | A small trade-off decision and reversible first choice |
| **O — Observe** | What happens when we really run it? | Screenshots, logs, tests, playback, and honest PASS / FAIL / UNKNOWN results |
| **P — Precision-Refine** | What is the smallest change that fixes the observed problem? | A bounded correction, a regression check, and a rollback route |
| **E — Essentialize** | Can another person reproduce or continue the result? | The artifact, clear instructions, limits, evidence, and a portable handoff |

**SCOPE is a loop, not a ceremony.** Revisit a stage when new information changes the answer.

## The 1 → 3 → 2 rule: define success before writing the middle

This is the architectural habit behind how StankGPT directs software development:

1. **Start** — Define the entry point, starting conditions, actors, and user-visible goal.
3. **Sanity checks / done** — Define the intended exit, failure boundaries, acceptance tests, and what proof would count.
2. **Do** — Only then design and implement the work that connects the two.

**1 → 3 → 2 is a design order**, not a claim that software executes out of sequence. At runtime, the program still starts, does its work, and reaches its exit/checks. Defining the finish line before coding the middle makes scope creep, fabricated completion, and unclear testing much easier to catch.

**The alpha rule:** reach a small, observable working prototype before branching into extra variants. If an ambitious idea cannot yet fit the current scope, document the research path and return to the accepted alpha; do not silently add the new idea and call the result finished.

## A practical SCOPE lesson: make a Unity character speak with Codex

**Objective:** A simple character can play one permitted voice clip, visibly react through its actual face rig, and stop on operator request.

**1 — Start.** Survey the existing Unity project, character hierarchy, `AudioSource`, face renderer, model permissions, and documented build path. Prefer an isolated scene or copy over altering the live show.

**3 — Define acceptance before implementation.** Confirm that (a) a real line is audible; (b) the correct character's face responds during playback; (c) the operator can stop speech; (d) the result can be inspected in the running Unity stage; and (e) source, test results, known limitations, and a handoff survive. A mock audio test alone is insufficient for hardware acceptance.

**2 — Implement.** Give Codex one bounded slice: use supported components to connect playback to the actor, add a stop path, run appropriate tests, and capture the actual result. Reject feature expansion or an engine rewrite that is not necessary for these acceptance points.

**Observe and refine.** Inspect the real playback or an actual test result. If a character's jaw never moves, diagnose the specific audio/face binding and change only that slice. Rerun the same acceptance checks.

**Essentialize.** Deliver the source revision, exact test outcome, short playback evidence, setup steps, and the next smallest supported task. A future learner should not have to reconstruct an undocumented chat history.

### A real project to inspect

The public [Shanny & Rev Live Puppet source](../README.md) implements a small example of voice-driven character playback:

- [Actor C# implementation](../unity/Assets/ShannyRevLivePuppet/Runtime/LivePuppetActor.cs): `AudioSource` and a `SkinnedMeshRenderer` with a jaw blendshape, driven by the playing audio.
- [Architecture](ARCHITECTURE.md): authenticated speech request → bounded worker → WAV validation → Unity audio source → face.
- [Hardware acceptance report, October 13, 2026](RESULTS.md): three real-voice/face playback cases per character, plus interruption/stop checks in a real Unity scene. The report also documents exactly what was **not** tested.

That example uses **audio-driven facial motion**, not phoneme-accurate lip synchronization. Source checks, simulated fixtures, actual Unity playback, and full livestream readiness are distinct levels of evidence.

## The Learning Mirror: evidence, not encouragement alone

Every lesson should end with a short, honest checkpoint:

```text
SCOPE LEARNING MIRROR
Intent: [what this exercise aimed to teach]
Covered: [what we explained and practiced]
Student demonstrated: [actual answer, test, or artifact — or not yet evidenced]
Confidence: [unassessed | introduced | practiced | verified]
Evidence: [link, screenshot, test result, or none]
Remaining gap: [the next specific uncertainty]
Next slice: [one bounded action]
```

**Do not award mastery just because someone read a tutorial or uploaded a file.** Give credit for demonstrated understanding and a usable result.

## SCOPE Mobile: a prepared curriculum, not a claimed graduate program

The underlying *SCOPE Mobile — The Phone as a Complete AI Workspace* student edition (v1.0, October 9, 2026) contains:

- **11 modules (00–10)** from practical setup and machine boundaries to GitHub, verification, deployment, and recovery.
- **Four guided labs:** a small browser app, a cloud run, an original short film, and a Pocket IDE Lite.
- **14 reusable instruction prompts**, assessments, and portable checkpoints.
- A phone-first route in which the learner can direct and review work on a phone while computing happens in an authorized cloud or local environment as appropriate.

The full student handbook and companion training package are separate review materials. This public page is an **accurate introduction**, not a claim that the complete curriculum has already been publicly deployed or that learners have graduated.

## What a first Codex community lesson could deliver

A short **"Build a Talking Unity Character with Codex"** lesson should include a starter brief, one scoped implementation, actual hardware or playback evidence where available, a recorded failure and correction, and a reusable handoff. The learner should be able to build their own character and know which outcomes are verified versus still research.

**Design principle:** Make the work approachable without pretending that software engineering has no constraints. Teach people how to define the task, recognize a working alpha, and expand carefully.

---

**Credit:** StankGPT / Strange Machinery. SCOPE is an independent creator-authored teaching method, not an official OpenAI curriculum or endorsement. © 2026 StankGPT / Strange Machinery. This public overview can be read and linked; other reuse of the underlying training materials requires the creator's permission unless separately licensed.
