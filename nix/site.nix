{ lib, runCommand }:
let
  # Keep the development tools and the rest of the checkout out of the web root.
  src = lib.fileset.toSource {
    root = ../site;
    fileset = lib.fileset.fileFilter (
      file:
      file.type == "regular"
      && builtins.any file.hasExt [ "html" "css" "js" "svg" "webp" "woff2" "txt" ]
    ) ../site;
  };
in
runCommand "capnshell-site" { inherit src; } ''
  mkdir -p "$out"
  cp -R "$src"/. "$out"/
  for file in index.html style.css page.js sea.js captain.webp fonts/FableSerif-Bold.woff2; do
    test -s "$out/$file"
  done
''
