# The usage CLI (https://usage.jdx.dev) that `bun run build:sdk` generates sdk/ with: nixpkgs'
# release with two fixes to its SDK generator, which usage-sdk.patch describes. Without them
# the client generated for cns does not compile. Use nixpkgs' own usage once it has both.
{ usage }:
usage.overrideAttrs (old: {
  patches = (old.patches or [ ]) ++ [ ./usage-sdk.patch ];
  # usage's tests pin what the generator wrote before the patch.
  doCheck = false;
})
