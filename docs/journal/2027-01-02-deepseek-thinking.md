---
task: none
board: none
status: done
completed: 2027-01-02T12:51:10Z
created: 2027-01-02T12:51:10Z
assignee: "claude"
artifacts: []
---

# DeepSeek reads and writes memory without thinking first

## Intent

Let a host use DeepSeek to organize memory. The provider was added in 44a2635
with a note that DeepSeek's thinking models return no text. Its current models
think by default, so the provider was not usable with them. Out of scope: other
providers, and any wire, schema or storage change.

## What was done

- `src/extraction/llm.ts` sends `thinking: { type: 'disabled' }` to DeepSeek only.
- `test/extraction-deepseek.test.ts` covers the address, key, setting, page
  writing, refusals and a missing key. The provider had no tests.
- `docs/overview.md` lists DeepSeek and its environment variable.
  `docs/conformance-status.md` records the change under 0.8.6.

DeepSeek documents the setting and its default at
https://api-docs.deepseek.com/guides/thinking_mode.

## Evidence

```
Gate:   npm run build                      → tsc clean
        npm test                           → 923/923 across 120 files (916/916 before the change)
        npm audit --omit=dev               → 0 vulnerabilities
        npm run verify:schemas             → 32 files OK
        npm run verify:adrs                → OK
        saas-integration-smoke             → pass
        coffee-adapter-smoke               → 54/54
Run:    2027-01-02, macOS, Node v26.7.0, n=1
Notes:  Two of the seven new tests fail without the change. Requests were
        simulated. No real DeepSeek key was used. The Techno Dev check and
        verify:coffee-gate were not run.
```

## Resulting state

A host can set `llm.provider` to `deepseek` with a current DeepSeek model. This
is part of the unreleased 0.8.6.

## Unresolved

- Try a real key before the release.
- Run `techno-run smartware-legacy check` on the pushed commit.
- Pod 0.1.0-beta.9 pins 0.8.5 and needs the 0.8.6 release to use this.
