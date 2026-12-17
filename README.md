# Docker Sync

Sync your [Obsidian](https://obsidian.md) vault with a server you host yourself, in one Docker container.

Work in progress. There is no release yet.

- **End-to-end encrypted.** Notes, file names and keys never leave your devices unencrypted. The server
  stores data it cannot read.
- **Live.** Changes show up on your other devices within seconds.
- **Yours.** The server is one container with one data folder. Moving it is copying that folder.

## How it works

The plugin needs the [Docker Sync server](https://github.com/ReyArlena/obsidian-dockersync-server)
running somewhere your devices can reach. The plugin connects only to the server address you enter and
sends your vault there, encrypted. Nothing is sent anywhere else.

Your vault is encrypted with a key that is made on your first device. A six-word passphrase, also made
by the plugin, lets your other devices get that key. Keep the passphrase in a password manager: the
server cannot recover it for you.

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

The encryption test vectors in `spec/` come from the server repository. `bun run sync-spec` copies them
again.

Some tests run the plugin's sync engine against the real server. They need a built server in a checkout
next to this one (`cargo build` in `../obsidian-dockersync-server`), or `DOCKERSYNC_BIN` pointing at a
`dockersync` binary. Without one they are skipped.

## Credits

Passphrases use the [EFF large wordlist](https://www.eff.org/dice) by the Electronic Frontier
Foundation, licensed [CC BY 3.0 US](https://creativecommons.org/licenses/by/3.0/us/).

## License

[MIT](LICENSE)
