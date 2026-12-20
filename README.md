# Docker Sync

Sync your [Obsidian](https://obsidian.md) vault with a server you host yourself, in one Docker container.

- **End-to-end encrypted.** Notes, file names and keys never leave your devices unencrypted. The server
  stores data it cannot read.
- **Live.** Changes show up on your other devices within seconds.
- **Yours.** The server is one container with one data folder. Moving it is copying that folder.

## How it works

The plugin needs the [Docker Sync server](https://github.com/ReyArlena/obsidian-dockersync-server)
running somewhere your devices can reach. The plugin sends your vault to the server address you enter,
encrypted, and nowhere else.

Your vault is encrypted with a key that is made on your first device. A six-word passphrase, also made
by the plugin, lets your other devices get that key. Keep the passphrase in a password manager: the
server cannot recover it for you.

## Installing

Docker Sync is not in Obsidian's community plugins yet. Until it is, install it by hand in one of two
ways. Either way the plugin ends up in a folder named `dockersync` in the vault's plugin folder,
`<vault>/.obsidian/plugins/`. The `.obsidian` folder is hidden on most systems.

### From a release

1. Download `dockersync.zip` from the
   [latest release](https://github.com/ReyArlena/obsidian-dockersync/releases/latest).
2. Unpack it into `<vault>/.obsidian/plugins/`. It holds one folder, `dockersync`.
3. In Obsidian, open the settings, go to "Community plugins", and enable Docker Sync. Restart Obsidian
   if it is not listed.

Or in a terminal:

```sh
cd "/path/to/vault/.obsidian/plugins"
curl -fsSLO https://github.com/ReyArlena/obsidian-dockersync/releases/latest/download/dockersync.zip
unzip -o dockersync.zip && rm dockersync.zip
```

To update, unpack a newer zip over the folder. Do not delete the folder first: the plugin keeps its
settings in it.

### From source

Needs git, [Bun](https://bun.sh) and Node.js.

```sh
cd "/path/to/vault/.obsidian/plugins"
git clone https://github.com/ReyArlena/obsidian-dockersync.git dockersync
cd dockersync
bun install
bun run build
```

Then enable Docker Sync under "Community plugins" as above. A clone alone is not enough: `main.js`, the
file Obsidian loads, is not in the repository and is made by the build.

This builds the newest state of the code. For a released version, run `git checkout 0.1.0` (or another
version) before `bun install`. To update, run `git pull`, `bun install` and `bun run build` again.

## Setting up a device

1. Create a user on the server: `dockersync user add <name>`. It prints an account key.
2. In Obsidian, run the command "Set up this device" and enter the server address, the user name and
   the account key. Give the device a name of its own: it is how your devices are told apart in the
   device list, in the history of a note and in the names of conflict copies. Setup says so if
   another of your devices has the name already.
3. On your first device, create a vault and save the passphrase that is shown. On every other device,
   join that vault and enter the passphrase.
4. Look at what the first sync will do, and start it. Nothing is deleted by the first sync.

## What it does when two devices change the same note

- Changes to different lines are merged.
- Changes to the same lines keep both versions: the other device's stays as the note, this device's is
  saved next to it as `Note (conflict, <device>, <date>).md`. Nothing is written into your notes.
- An edit wins over a deletion. A deleted note that was edited elsewhere comes back.
- An unusually large deletion is held back until you confirm it.

The state of sync is in the status bar, and behind the cloud icon in the ribbon on phones.

## Conflicts

The sync status has a button "View conflicts", with the number of files that wait. It lists every
note that was kept in two versions and every settings file that differs between this device and the
server. For each file you choose:

- **Use this device's**: this device's version goes to the server and to your other devices.
- **Use the server's**: the server's version replaces this device's.
- **Merge**: opens the merge tool, described below.
- **Keep both** (notes only): both files stay in the vault as they are and the conflict is closed.

### The merge tool

The two versions are shown next to each other, line by line: the server's on the left in red, this
device's on the right in green. Lines that are the same in both are folded away.

- The left side cannot be changed. The right side is what gets saved.
- The arrows between the two sides take the server's lines for that difference into your version.
- You can type on the right like in any note, and undo with the usual keys. To keep both, copy from
  the left and paste on the right.
- The arrows at the top step through the differences, and "Take everything from the server" makes
  your version the server's.
- "Save and send to the server" keeps the right side as the file and sends it to your other devices.
  Closing with changes that were not saved asks first.

On a narrow screen, such as a phone, there is one column instead: the server's lines in red above
yours in green, with "Keep mine" and "Take the server's" on each difference.

A version that is replaced on this device is kept for a week in the `stash` folder inside the plugin's
folder. The second file of a note goes to the trash once you have chosen.

## Obsidian's settings

Off by default. In the plugin's settings you choose, for each device, which parts of Obsidian's own
settings folder are synced: options and hotkeys, themes and snippets, and the settings of community
plugins. A phone can leave out what only the desktop needs.

- No settings file is replaced without you. Where this device's settings differ from the server's
  when you switch a part on, or a settings file is changed on two devices at once, neither side is
  touched: the file waits under [View conflicts](#conflicts) until you choose.
- Obsidian picks up most settings by itself when they arrive: options, hotkeys, themes, snippets,
  and the settings of plugins that are made for it. For the rest you are asked to reload Obsidian.
- A plugin that has not loaded the settings that arrived yet could save its old ones over them. Such
  a file is not sent: it is listed as a conflict instead.
- The layout of windows and panes is never synced, and neither are this plugin's own settings.
- The exclude list also works for settings files, by their path in the vault: a line
  `.obsidian/plugins/some-plugin/data.json` keeps the settings of that plugin on this device.

## Community plugins

Plugins themselves are not synced, and this plugin never installs one. Each device tells the others
which community plugins it has, in which version, and whether they are switched on. The plugin's
settings list every plugin any of your devices has:

- A plugin this device does not have gets a button "Show in community plugins". It opens the
  plugin's page in Obsidian's own browser of community plugins, where you install it. A plugin that
  is not in Obsidian's directory has no page: install it the way you did on the other device.
- Which plugins are switched on stays up to each device.
- The list of a device that is signed out is removed.

With "Sync the settings of community plugins" on:

- The settings of a plugin are synced on the devices that have that plugin. Removing a plugin on one
  device leaves its settings on the others alone.
- A plugin you install takes its settings from your other devices, without asking. To tell a new
  plugin from one that was there before, the plugin puts a small file `.dockersync` into the folder
  of every community plugin. It holds one line of text and is never synced. It is not written into
  a folder that is a link or holds a Git repository.

## Sharing a note

If the server has sharing switched on, "Share as web page" in a note's menu publishes the note as a
page that anyone with the link can read. Nothing else about the vault becomes public.

- A shared page is the one thing that is **not encrypted**: this device renders the note and uploads
  the page, with the pictures and notes it embeds. Everything you do not share stays encrypted.
- The page follows the note. A few seconds after an edit has synced, the page is made again.
- Links to other notes work if those notes are shared too. Otherwise they lead to a page that says
  the note is not currently shared. Nothing about an unshared note is revealed, not even its name.
- The link is written to a property of the note, `dockersync-share` unless you change the name in
  the settings. The property only shows what the server knows: changing or removing it by hand does
  not share or unshare anything, and it is put back. A value of your own in that property is left
  alone in notes that are not shared.
- "Stop sharing" takes the page down. So does deleting the note.
- "Show shared notes" in the command palette lists everything that is shared.

## History

The server keeps older versions of your files and files you deleted, for 30 days unless you change it
in the settings. "Show sync history" in a file's menu lists the versions of that file, shows what
changed since, and restores one. "Show deleted files" in the command palette brings deleted files back.
All of it is decrypted on your device.

## Symbolic links

A folder or file in the vault that is a symbolic link is never synced, on any device. What a link
points at lies outside the vault: it can be large, and changes from your other devices would be
written into it. The settings name the links that were found. Phones have no links.

- A folder can be swapped for a link, or a link for a folder, at any time, with Obsidian open or
  closed. The plugin looks at a path, and at every folder above it, right before it sends, writes,
  renames or removes anything there.
- A folder that becomes a link stops syncing on this device, and a notice says so. Nothing in it is
  deleted on the server or on your other devices.
- A link that becomes a real folder again is synced again, with what changed on either side
  meanwhile: a note that was changed here and on another device is merged as usual. A note that is
  missing from the folder is not taken for deleted, it comes back from the server. Removing the
  link without putting a folder in its place brings the whole folder back the same way.
- A note that is moved, on another device, into a folder that is a link here is removed from this
  device, to the trash. If it was edited here meanwhile, it stays as a new note.
- To move a synced folder out of the vault and link it back, pause syncing first. While the folder
  is gone and the link is not there yet, its notes look deleted, and that is what would be synced.

## Where the key is kept

The sign-in of a device and the key of the vault are kept in Obsidian's keychain, not in the plugin's
settings file. On a system without a secret store, Obsidian keeps its keychain unencrypted and tells
you so. Your notes are in plain files on the same device either way.

Not synced: community plugins themselves, empty folders, [symbolic links](#symbolic-links), and
whatever is on the exclude list of the device. Requires Obsidian 1.13 or later.

## Development

```sh
bun install
bun run dev      # build main.js and rebuild on change
bun test
bun run lint
```

To try the plugin, link this folder into a test vault and enable it under Community plugins:

```sh
ln -s "$PWD" "/path/to/vault/.obsidian/plugins/dockersync"
```

To try it in several vaults at once, each needs a plugin folder of its own, or they would share one
settings file. List the vaults in a `.env` file here, separated by `:` (`;` on Windows), and every build
is copied into each of them:

```sh
DOCKERSYNC_DEV_VAULTS="/path/to/vault one:/path/to/vault two"
```

With the [Hot Reload](https://github.com/pjeby/hot-reload) plugin enabled in those vaults, a new build is
loaded as soon as it is copied.

The encryption test vectors in `spec/` come from the server repository. `bun run sync-spec` copies them
again.

Some tests run the plugin's sync engine against the real server. They need a built server in a checkout
next to this one (`cargo build` in `../obsidian-dockersync-server`), or `DOCKERSYNC_BIN` pointing at a
`dockersync` binary. Without one they are skipped.

### Releasing

Set the version in `package.json`, run `bun run version` (it copies the version into `manifest.json` and
`versions.json`), move the changelog entries under the new version, commit, and push a tag that is the
bare version number, for example `0.1.0`. The release workflow builds the plugin and attaches `main.js`,
`manifest.json`, `styles.css` and `dockersync.zip` (a folder with those three files) to a draft release
that lists the commits since the release before, grouped by type. It stops when the tag is not the version in `manifest.json` or the changelog has no
entries under that version. Publishing the draft is the release. `scripts/release-notes.sh HEAD` prints
the notes a release of the current commit would get.

## Credits

Passphrases use the [EFF large wordlist](https://www.eff.org/dice) by the Electronic Frontier
Foundation, licensed [CC BY 3.0 US](https://creativecommons.org/licenses/by/3.0/us/).

## License

[MIT](LICENSE)
