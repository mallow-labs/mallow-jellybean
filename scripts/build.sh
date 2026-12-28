#!/bin/bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# SBPFv3 stack frames are a fixed 4,096 bytes with no gap between them, so a larger
# frame silently overwrites the frames next to it. The compiler only prints a
# message, and prints it for unused dependency code too. Fail if a function it
# names is in the linked program.
assert_stack_frames() {
    local log="$1" elf="$2" fn
    for fn in $(sed -nE 's/.*Function ([^ ]+) overflows the maximum allowed frame space.*/\1/p' "$log"); do
        if grep -aqF "$fn" "$elf"; then
            echo "$fn needs more than one stack frame and is in $elf" >&2
            exit 1
        fi
    done
}

# Phase 1: generates the IDL and types. Its .so is a v0 build that phase 2 replaces.
anchor build

# Phase 2: rebuild the .so for SBPFv3. SIMD-0500 disabled deploying and upgrading
# v0, v1 and v2 programs on devnet and mainnet. This cannot be folded into
# `anchor build -- --arch v3`: anchor passes its own --tools-version, which
# cargo-build-sbf rejects as a duplicate. platform-tools v1.54 matches
# `solana_version` in Anchor.toml. Remove the v0 file first, or a cached v3 build
# can skip writing the new one.
rm -f target/deploy/mallow_jellybean.so
(cd program && cargo build-sbf --arch v3 --tools-version v1.54 --sbf-out-dir ../target/deploy) 2>&1 | tee target/build-sbf.log
assert_stack_frames target/build-sbf.log target/sbpfv3-solana-solana/release/mallow_jellybean.so
