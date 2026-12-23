#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
node --test tests/structure/zensu-update.test.js
