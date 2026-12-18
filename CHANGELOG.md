# Changelog

All notable changes to Docker Sync are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Encryption format version 1, checked against the same test vectors as the server.
- Six-word passphrases from the EFF large wordlist.
- Sync engine: pulls and pushes changes, follows renames, merges text that was
  changed on two devices and keeps both versions when the changes overlap.
- Exclude list patterns and a guard that holds back unusually large deletions.
- Client for the server's API and for its live connection, which reconnects
  by itself.
- Setup on a device: sign in with an account key, create or join a vault, and
  a preview of the first sync before anything is changed.
- Sync status in the status bar and the ribbon, with a status page.
- Syncing as you type, with changes from other devices arriving in the open
  note.
- Settings: pause, live updates, sync interval, largest file, exclude list,
  symlinked folders and files (off by default), devices with sign out, a new
  passphrase, and a sync log.
- A copy of a note is stashed for a week before a merge replaces it.
- Version history of a file, with what changed since and a way to restore.
- Deleted files that can be brought back, and a setting for how long the
  server keeps history.
- A page to review a conflict: what differs, and keep this device's version,
  the other one, or both.
- Sync of Obsidian's own settings, chosen per device in three parts: options
  and hotkeys, themes and snippets, and the settings of community plugins.
  A reload is offered when settings arrive from another device.
- Switching a part of the settings on asks whose settings to use where this
  device and the server differ.
- Settings files that the server's replaced are shown in the settings while
  they are kept, and can be put back from there.
- A list of the community plugins of every device, with a button that
  installs a plugin another device has from the community directory. The
  plugins themselves are not synced, and neither is which of them are
  switched on.
- Sharing: a note can be published as a web page for anyone with the link.
  The page follows the note when it changes, links between shared notes
  work, and the link is kept in a property of the note.
- Large files are sent in parts, so a proxy that limits request size is not
  in the way.
- Names that differ only in upper and lower case count as one name, so a
  vault syncs between file systems that tell them apart and those that do
  not (macOS, Windows, phones).
- Two notes can swap names.
