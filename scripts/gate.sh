#!/bin/sh
npm run typecheck && for t in /tmp/agents "$(getconf DARWIN_USER_TEMP_DIR)"; do mkdir -p "$t"; TMPDIR="$t" npm test || exit 1; done
