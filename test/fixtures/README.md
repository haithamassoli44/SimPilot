# Test fixtures

`catalog-0.15.0.json` is the output of [SimSlim](https://github.com/MobAI-App/simslim) 0.15.0's
`simslim profiles --json` and `simslim doctor --list --json`, combined as SimPilot caches it
(`lib/simslim.js`, `catalog()`). It lets the unit tests compute profiles without SimSlim installed.
SimSlim is MIT-licensed, © 2026 Interlap; its license is reproduced in `SIMSLIM-LICENSE`.
