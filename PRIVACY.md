# Privacy

This repository is public, and so is every commit in its history. Nothing in it identifies a person, a machine or a network.

## What never goes in

- IP and MAC addresses, hostnames, private ports.
- Emails, usernames and account handles other than the repository's own, home-directory paths.
- API keys, tokens, cookies, passwords, anything token-shaped. Keys live in `~/.search-router/keys.env` or the environment, never in the tree.
- Real queries from your own use. Recorded service answers under `src/*/fixtures/` come from queries made of public words, with key values replaced by `[key]`.

## How the guard works

The hooks in `.githooks/` run two scanners before anything leaves your machine: on the staged change and the commit identity before a commit, on the commit message, and on the whole history before a push. Turn them on once per clone:

```
git config core.hooksPath .githooks
```

`tools/privacy_scan.py` knows the rules in `tools/privacy_rules.json` and prints the rule that fired and where, never the matched value. Names that are private to you (machines, projects, people) go in a rules file outside the repository, in the same format: `~/.config/agent-genops/private_rules.json`, or the path in `AGENT_GENOPS_PRIVATE_RULES` (the scanner comes from the agent-genops project; see `tools/PROVENANCE`). Set `AGENT_GENOPS_REQUIRE_PRIVATE=1` to make the scan fail when that file is missing.

CI runs `./check` only. The scans run in the hooks, so a clone without them on has no guard; on GitHub, also turn on secret scanning with push protection.

## Second scan: Betterleaks

[Betterleaks](https://github.com/betterleaks/betterleaks) is an offline secret scanner with a broad rule set for provider keys and tokens. `tools/secret_scan.sh` wraps it, and the hooks run it after the privacy scan: the index before a commit, the message as it will be kept, and the history before a push. It never prints a value; a finding is one line, `rule path:line commit`. Install it once per machine (`brew install betterleaks`, or a release from its repository); without it the hooks fail and say so.

A false positive: put `betterleaks:allow` in a comment on the same line, or list the finding as `path:rule:line` in `.betterleaksignore` at the repository root and commit that file with the change, so the exception is reviewed.

## If something leaks

Revoke the key or token first; a pushed commit has been seen even if it is rewritten later. Then decide whether to rewrite the history.
