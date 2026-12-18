{
  description = "Standalone Bun-compiled Cap'n Web shell peers";

  # An exact commit, so `nix flake update` can only move it by editing this line.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/e62746b0b472753ef019baceab6f1e2e52014980";

  outputs =
    { self, nixpkgs }:
    let
      # The platforms nix/bun.nix has Bun releases for (not Intel macOS).
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          bun = pkgs.callPackage ./nix/bun.nix { };
          capnweb-shell = pkgs.callPackage ./nix/package.nix { inherit bun; };
          portless = pkgs.callPackage ./nix/portless.nix { };
          site = pkgs.callPackage ./nix/site.nix { };
        in
        {
          inherit capnweb-shell portless site;
          cns = capnweb-shell;
          default = capnweb-shell;
          usage = pkgs.callPackage ./nix/usage.nix { };
          test-site = pkgs.callPackage ./nix/site-test.nix { inherit site; };
          cns-site = pkgs.writeShellApplication {
            name = "cns-site";
            runtimeInputs = [
              portless
              pkgs.bash
              pkgs.browser-sync
              pkgs.coreutils
              pkgs.curl
              pkgs.tmux
            ];
            text = builtins.readFile ./nix/cns-site.sh;
          };
        }
      );

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/cns";
          meta.description = "Bidirectional Cap'n Web shell CLI";
        };
        capnweb-shell = self.apps.${system}.default;
        cns = self.apps.${system}.default;
        site = {
          type = "app";
          program = "${self.packages.${system}.cns-site}/bin/cns-site";
          meta.description = "Serve the landing page from this checkout with live reload";
        };
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          siteTools = with self.packages.${system}; [ cns-site portless ];
          siteHook = ''
            if [[ ''${CNS_SITE_AUTOSTART:-auto} == 1 || ( ''${CNS_SITE_AUTOSTART:-auto} == auto && $- == *i* ) ]]; then
              cns-site start || echo "The shell is ready, but the site could not start." >&2
            fi
          '';
        in
        {
          site = pkgs.mkShellNoCC {
            packages = siteTools;
            shellHook = siteHook;
          };
          default = pkgs.mkShell {
            packages = siteTools ++ [
              (pkgs.callPackage ./nix/bun.nix { })
              pkgs.bash
              pkgs.git
              pkgs.dotenvx
              # Checks the formal rules in specs/: `bun run verify:specs`. It brings its own Java.
              # mise.toml and specs/specs.json name the same version.
              pkgs.quint
              # Reads what `cns --usage-spec` prints: `usage generate markdown`, `completion`
              # and `sdk`, which `bun run build:sdk` writes sdk/ with.
              self.packages.${system}.usage
            ];
            shellHook = siteHook + ''
              echo "capnweb-shell: bun install --frozen-lockfile --ignore-scripts; bun run build"
            '';
          };
        }
      );

      # `pkgs.cns` for a nixpkgs that imports this overlay.
      overlays.default = final: _prev: {
        cns = self.packages.${final.stdenv.hostPlatform.system}.default;
      };

      # services.cns: the paired daemon as a service. See README.md's Nix section.
      nixosModules.default = import ./nix/modules/nixos.nix self;
      nixosModules.cns = self.nixosModules.default;
      homeModules.default = import ./nix/modules/home-manager.nix self;
      homeModules.cns = self.homeModules.default;
      # The older name some Home Manager configurations use.
      homeManagerModules = self.homeModules;

      checks = forAllSystems (
        system:
        {
          package = self.packages.${system}.default;
          inherit (self.packages.${system}) site cns-site;
        }
        // nixpkgs.lib.optionalAttrs (nixpkgs.lib.hasSuffix "-linux" system) {
          # Evaluates the NixOS module and builds its systemd unit, without a VM.
          nixos-module =
            (nixpkgs.lib.nixosSystem {
              modules = [
                self.nixosModules.default
                {
                  nixpkgs.hostPlatform = system;
                  boot.isContainer = true;
                  system.stateVersion = "25.11";
                  users.users.alice = {
                    isNormalUser = true;
                    home = "/home/alice";
                  };
                  services.cns = {
                    enable = true;
                    user = "alice";
                    openFirewall = true;
                  };
                }
              ];
            }).config.systemd.units."cns.service".unit;
        }
      );
    };
}
