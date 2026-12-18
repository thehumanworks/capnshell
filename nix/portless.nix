# Portless isn't in the pinned nixpkgs. Its npm release bundles all JS dependencies.
{ lib, stdenvNoCC, fetchurl, nodejs_24 }:
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "portless";
  version = "0.19.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/portless/-/portless-${finalAttrs.version}.tgz";
    hash = "sha256-N0DHUs5mD9aFsT9eOLzNBDmz7pBB0rXeX/GgVz5K06g=";
  };

  dontBuild = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/lib/portless"
    cp -R dist package.json "$out/lib/portless/"
    cli="$out/lib/portless/dist/cli.js"
    substituteInPlace "$cli" --replace-fail '#!/usr/bin/env node' '#!${lib.getExe nodejs_24}'
    chmod +x "$cli"
    ln -s "$cli" "$out/bin/portless"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/portless" --version
  '';

  meta = {
    description = "Stable local URLs for development servers";
    homepage = "https://portless.sh";
    mainProgram = "portless";
    license = lib.licenses.asl20;
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
