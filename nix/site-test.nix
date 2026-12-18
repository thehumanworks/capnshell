{ lib, stdenvNoCC, fetchurl, runCommand, writeShellApplication, python3, chromium, site }:
let
  platform = stdenvNoCC.hostPlatform;
  version = "0.9.0";
  hashes = {
    x86_64-linux = "sha256-jF1KKWOihWkx8yUWMMVie4tehM0cXwLwGY9tsjwAt6Q=";
    aarch64-linux = "sha256-jjIDtg3QckNjc7CH5tbaiJRgBSoLFz73VACgUb+9i6c=";
    aarch64-darwin = "sha256-AyqJmCKQ5BcPBO9yO4dz1FLq57GOAO63x777OhIJqDc=";
  };
  # The release binary includes the specification runtime and its TS modules.
  src = fetchurl {
    url = "https://github.com/antithesishq/bombadil/releases/download/v${version}/bombadil-${platform.system}";
    hash = hashes.${platform.system};
  };
  bombadil = runCommand "bombadil-${version}" { } ''
    install -Dm755 ${src} "$out/bin/bombadil"
  '';
in
writeShellApplication {
  name = "test-site";
  runtimeInputs = [ bombadil python3 ];
  text = lib.optionalString platform.isLinux ''
    export CHROME="''${CHROME:-${lib.getExe chromium}}"
  '' + ''
    export CNS_TEST_SITE=${site}
    exec python3 ${../tests/site}/run.py "$@"
  '';
}
