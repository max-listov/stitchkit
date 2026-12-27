---
title: "ADR 0403 — The window of a disk image is written, not staged"
description: "The look of a .dmg in Finder is one .DS_Store that StitchKit writes itself. No Finder, no permission and no mounted image during a build."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0403 — The window of a disk image is written, not staged

**Relations:** Serves **I9**. Extends [ADR 0353](0353-macos-multi-component-signing-and-atomic-dmg-builder.md), which builds and signs the image.

## Context

A person who opens the installer of a product sees one icon in the corner of a white window. The size of the window, the places of the icons and the picture live in `.DS_Store` of the image. Apple does not document that file.

The usual way is to mount a writable image, have Finder arrange the window by AppleScript and pack the image again. It needs a person at the screen: macOS asks for the right to control Finder, windows open during the build, and a build server has neither.

## Decision

`window` of `buildSignedDmg` describes the window as data, and StitchKit writes the `.DS_Store` into the folder the image is made of. The steps after that are the same as without a window.

- **One page.** The image holds an app and at most one link, so the records always fit into one page of the file. Splitting pages is not implemented; names too long for it are refused.
- **The picture is found by its name.** `.DS_Store` refers to the picture with an alias. An alias can also hold the number of the file and the dates of the volume, which exist only after the image does. Ours says that they are unknown, and macOS looks for the path on the volume. So nothing is mounted during a build.
- **No theme option.** Finder writes the names under the icons itself: black on a picture, in the dark theme too (macOS 27.2.1, 2026-12-26). So one light picture serves both, and without a picture the window has the colour of the theme.

## Rejected

- **Finder and AppleScript:** the reasons above.
- **A package for it.** `ds-store` for JavaScript compiles a native addon on installation, and `appdmg` stands on it (read on npm, 2026-12-26). What we need of the format is under two hundred lines.
- **A switch per product.** A product describes itself with data.

## Consequences

The format is read from the open `ds_store` and `mac_alias` packages for Python. A test reads the bytes back by the same description, and a new macOS can still change what Finder takes. That is seen only on a Mac, so the look is checked there before a release that changes this code. On macOS 27.2.1 the picture was found by its name on an APFS image, and the window had the size and the places it was given.
