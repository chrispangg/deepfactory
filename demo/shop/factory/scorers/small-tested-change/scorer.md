---
name: Small tested change
description: The change is focused and a test covers it.
stages: [build]
labels:
  - { value: pass, score: 1, description: Focused and tested. }
  - { value: fail, score: 0, description: Unrelated edits or no test. }
passingScore: 1
samplingRate: 100
---
Return `pass` only if the diff does what was asked, changes nothing else, and adds a test that would fail without it.
