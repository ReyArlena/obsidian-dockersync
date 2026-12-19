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
- Setup points out a device name that another of your devices has already,
  and asks for another. Connecting again keeps the name.
- After too many wrong account keys, setup says how long the server asks to
  wait.
- Sync status in the status bar and the ribbon, with a status page.
- Syncing as you type, with changes from other devices arriving in the open
  note.
- Settings: pause, live updates, sync interval, largest file, exclude list,
  devices with sign out, a new passphrase, and a sync log.
- Symbolic links are never synced. A path is looked at right before anything
  is sent, written, renamed or removed there, so a folder that is swapped for
  a link while Obsidian is open is not written through and is not taken for
  deleted. A notice says when a folder that was synced has become a link, and
  a link that becomes a folder again is synced again. The settings name the
  links that were found.
- A copy of a note is stashed for a week before a merge replaces it.
- Version history of a file, with what changed since and a way to restore.
- Deleted files that can be brought back, and a setting for how long the
  server keeps history.
- A list of conflicts behind "View conflicts" in the sync status: every note
  that was kept in two versions and every settings file that differs. For
  each, keep this device's version, the server's, or merge the two.
- A merge tool: both versions next to each other, a choice per difference,
  and a result that can be edited before it is sent to the server.
- Sync of Obsidian's own settings, chosen per device in three parts: options
  and hotkeys, themes and snippets, and the settings of community plugins.
  A settings file that differs waits for a decision, and a reload is asked
  for only where Obsidian does not pick the settings up by itself.
- A list of the community plugins of every device, with a button that opens
  a plugin's page in Obsidian's community plugins. The plugins themselves
  are not synced or installed, and neither is which of them are switched on.
- A plugin installed on a device takes its settings from the other devices.
- The exclude list applies to settings files too.
- Sharing: a note can be published as a web page for anyone with the link.
  The page follows the note when it changes, links between shared notes
  work, and the link is kept in a property of the note.
- Large files are sent in parts, so a proxy that limits request size is not
  in the way.
- Names that differ only in upper and lower case count as one name, so a
  vault syncs between file systems that tell them apart and those that do
  not (macOS, Windows, phones).
- Two notes can swap names.
