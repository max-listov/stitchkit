---
title: "ADR 0409 — A command tells the environment that started its agent"
description: "A CLI adds two lines to a file named by the environment, says only what the operation describes as shown, and is the same command whoever listens."
type: decision
status: accepted
amendedBy: ["0422"]
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0409 — A command tells the environment that started its agent

**Relations:** Serves **I1**. Stands on [ADR 0196](0196-a-tool-answer-is-a-declared-view.md), which keeps the tool options of an operation in one group.

## Context

An agent works through commands in a shell. The environment that runs the agent shows a person what it does, and all it has is the text of the shell call. A loop over ten commands, a pipe or an answer sent to a file says nothing there, and a parser of shell text guesses.

The program knows exactly what it did. It has the name of the operation, the arguments after they were read and the answer after it was checked.

## Decision

1. The environment names a file in `STITCHKIT_STEPS`. `createCli` adds one line as a command starts and one as it ends. Without the variable nothing is opened.
2. The command does not depend on the file. A line that cannot be written is lost in silence, because an answer, an exit code or a word on stderr that changed with the listener would break the agent.
3. Nothing of the arguments or of the answer is told unless the operation names it in `tool.shown`. A list of what to hide would leak the first key that nobody thought of. (amended by ADR 0422: the text of an error is told as `reason`, when it quotes no argument that `shown` does not show.)
4. `shown` is data: texts with holes into the arguments and the answer. One hole alone gives the value, so a number reaches the reader as a number. A CLI also has the commands of a server, and a function does not travel in a tool list. It travels in `_meta` under `stitchkit/shown`.
5. The holes are checked against the schemas where a server is built and where a program starts. `defineContract` does not check them, because a browser imports the contract and tells no steps.
6. A description from a server that does not fit its schemas is dropped, and the command stays. It is advice about a tool that works without it, as an annotation is.
7. The commands of the program itself tell their steps as the operations of a contract do. They do not go through `hooks`, so the steps are not built on `hooks`.
8. One line is one write of at most 8 KB to a file opened for appending, so parallel commands need no lock. (amended by ADR 0442: at most 64 KB.)
9. A step ends after the answer is printed, because only then the exit code is known, and a command that exits with another code than 0 is not told as a success. A program can answer "Rejected" and exit with 1: the answer is told with the failure.
   A main value made of the arguments alone is told from the start and stays with any end, because it says what was asked. One that names the answer, or has no hole and so may name what was reached, waits for the answer.
   After `--wait` the answer is of the operation that was asked again, so its description tells the end. The name stays that of the command.
10. An operation that does several things by one argument describes each under `shown.action`, chosen by the value of that argument. One name, one effect and one result for all of them could not tell a list from a change. It stays data, so it travels with the rest.
11. A program that reads its command line itself calls `startCliStep`. It takes the same description and writes through the same code, because a second writer of the lines would drift from the first. The program says how the command ended, `succeed`, `refuse` or `fail`: only `createCli` has a result to read it from. A process that ends without a word is told by its exit code.
12. A call through MCP is described by `describeToolCall`, the code that writes the step, given the name, the arguments and the answer that a conversation keeps. It writes nothing: the environment has the call already. A second reading of the description in the environment would drift from the first.
13. The descriptions reach the environment from the program, by `<program> shown`, and not from its server. The environment has no key to the server and must not take one. `status` does not carry them: it is one short line, and a program can have hundreds of tools.
14. A command that keeps a server, such as `mcp`, says `serves` and is no step. The environment starts it and keeps it for a session, so a step of it would run all that time and name nothing an agent did. The declaration says it, because the names of such commands differ, and the first line is written before the command runs.
15. A row of a list can name its brand. The step carries the name and no picture and keeps no list of names: the marks belong to whoever draws, and one that is not known there is left out.
16. With `NODE_ENV=test` nothing is told. An agent runs the tests of a project in its own shell, and they inherit the variable: one run of the tests of this repository added about three thousand commands to a conversation. The rule is in the code that writes the line, because a project that removes the variable in a preload does not reach all of them: `Bun.spawn` without `env` gives a child the environment the process started with. `bun test` sets `NODE_ENV`, and a child has it in the same ways as it has the file.

`view` was not free as a name: `tool.view` is the answer for a model. `shown` is for a person.

## Rejected

- **A socket of the environment.** A command would wait for a reader, and a reader that is gone would have to be noticed.
- **A line on stderr.** It ends in the answer of the agent, and `2>/dev/null` takes it away.
- **`hooks` of the program.** Every program would have to write it, and native commands have none.

## Consequences

- The start of a program costs about 0.05 ms for each described command, a step about 0.05 ms and the first one of a process about 1.5 ms. A browser bundle grew by 9 bytes.
- A command that is killed leaves a start without an end. The reader decides by the `pid`.
- The calls of `createCliInvoker` are not told one by one. The command around them is the step.
