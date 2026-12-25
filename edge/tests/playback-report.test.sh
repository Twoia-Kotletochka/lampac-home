#!/usr/bin/env bash
set -euo pipefail

# No host SDK or production changes. Copy the running container's runtime read-only,
# use a pinned Roslyn compiler, and discard all test artifacts on exit.
repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
test_container=${LAMPAC_TEST_CONTAINER:-lampac}
test_dir=$(mktemp -d /tmp/lampac-playback-harness.XXXXXX)
cleanup() {
    # The deletion target is exactly this script's validated mktemp directory.
    if [[ "$test_dir" == /tmp/lampac-playback-harness.* && -d "$test_dir" ]]; then
        rm -rf -- "$test_dir"
    fi
}
trap cleanup EXIT

docker cp "$test_container:/usr/share/dotnet" "$test_dir/dotnet"
docker cp "$test_container:/lampac/Shared.dll" "$test_dir/Shared.dll"
curl --fail --silent --show-error --max-time 60 \
    https://api.nuget.org/v3-flatcontainer/microsoft.net.compilers.toolset/4.14.0/microsoft.net.compilers.toolset.4.14.0.nupkg \
    -o "$test_dir/compiler.nupkg"
unzip -q "$test_dir/compiler.nupkg" -d "$test_dir/compiler"
runtime_version=$("$test_dir/dotnet/dotnet" --list-runtimes | grep -E '^Microsoft.NETCore.App 10\.' | awk '{print $2}' | sort -V | tail -1)
asp_version=$("$test_dir/dotnet/dotnet" --list-runtimes | grep -E '^Microsoft.AspNetCore.App 10\.' | awk '{print $2}' | sort -V | tail -1)
[[ -n "$runtime_version" && -n "$asp_version" ]]
references=()
for library in "$test_dir/dotnet/shared/Microsoft.NETCore.App/$runtime_version/"*.dll \
    "$test_dir/dotnet/shared/Microsoft.AspNetCore.App/$asp_version/"*.dll; do
    references+=("-r:$library")
done
DOTNET_ROLL_FORWARD=Major "$test_dir/dotnet/dotnet" "$test_dir/compiler/tasks/netcore/bincore/csc.dll" \
    -nologo -target:exe "-out:$test_dir/PlaybackReportHarness.dll" "${references[@]}" \
    "-r:$test_dir/Shared.dll" "$repo_dir/lampac-docker/modules/TorrentActions/ModInit.cs" \
    "$repo_dir/lampac-docker/modules/TorrentActions/AerialProxy.cs" \
    "$repo_dir/edge/tests/PlaybackReportHarness.cs"
cp "$repo_dir/edge/tests/PlaybackReportHarness.runtimeconfig.json" "$test_dir/PlaybackReportHarness.runtimeconfig.json"
"$test_dir/dotnet/dotnet" "$test_dir/PlaybackReportHarness.dll"
