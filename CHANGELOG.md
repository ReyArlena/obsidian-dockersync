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
