# Changelog

All notable changes to Docker Sync are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Releases have `dockersync.zip` attached: the plugin folder, ready to unpack
  into a vault. The readme says how to install by hand and from source.

## [0.1.0] - 2026-12-19

### Added

- End-to-end encrypted sync with a server you host yourself. A six-word
  passphrase lets your other devices join a vault.
- Setup on a device with a preview of the first sync. It points out a device
  name that is taken already, and says how long to wait after too many wrong
  account keys.
- Live sync as you type, with changes from other devices arriving in the open
  note. The state of sync is in the status bar and the ribbon.
- Changes to different lines of a note are merged. Overlapping changes keep
  both versions, and an unusually large deletion waits for confirmation.
- A list of conflicts behind "View conflicts": keep this device's version,
  the server's, or merge the two in a merge tool. A version that is replaced
  on a device is kept there for a week.
- Version history of a file with a way to restore, deleted files that can be
  brought back, and a setting for how long the server keeps history.
- Sync of Obsidian's own settings, chosen per device: options and hotkeys,
  themes and snippets, and the settings of community plugins. A settings file
  that differs waits for a decision.
- A list of the community plugins of every device, with a link to each
  plugin's page. Plugins themselves are not synced or installed.
- Sharing: a note can be published as a web page that follows the note, with
  working links between shared notes.
- An exclude list per device, which applies to settings files too. Symbolic
  links are never synced.
- Renames are followed, two notes can swap names, large files are sent in
  parts, and names that differ only in upper and lower case count as one.
- Settings to pause syncing, sign devices out, make a new passphrase and read
  the sync log.
