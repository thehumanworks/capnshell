# Cap’n Shell landing page

## Local development

From the repository root, open the site shell with Nix flakes enabled.

```sh
nix develop .#site
```

Open the URL printed by the shell. A fresh Portless proxy serves <http://capnshell.localhost/>. On Linux systems that reserve port 80, it uses <http://capnshell.localhost:1355/>. If another service occupies port 80, use `PORTLESS_PORT=1355 nix develop .#site`. An existing Portless proxy keeps its settings. No global npm install, sudo or certificate setup is required.

Both `nix develop .#site` and the full `nix develop` shell start the same background server. BrowserSync watches the working copy of `site/`, injects CSS changes in place and reloads the page when you edit HTML or JavaScript. The server stays up when you exit. Reopening the shell reuses it.

```sh
cns-site status     # Check the route and print the URL
cns-site stop       # Stop this site and leave the shared proxy running
cns-site start      # Start it again in the current checkout
```

Stop the server before switching checkouts. To run in the foreground with logs, use `nix run .#site` from the checkout and stop with Ctrl+C. Set `CNS_SITE_AUTOSTART=0` to skip automatic startup. Noninteractive commands such as `nix develop -c …` skip it by default. Set `CNS_SITE_AUTOSTART=1` to enable it there.

## Static build

```sh
nix build .#site
```

Serve the contents of `result/` as the document root. The output contains the page, scripts, styles, artwork, fonts and font licenses. All URLs for these files are relative. The published page requires no server runtime or live-reload tools. When adding an asset, stage it in Git so the flake sees it.

## Editing

- `index.html` contains the page copy, setup commands and navigation. Check command changes against the repository README.
- `page.js` drives the feature examples, copy buttons, menu and scroll effects. The terminal displays sample sessions. No command is executed.
- `sea.js` draws the swells and spray, positions the boat and animates the eyes and pennant. The overlays use the 1374 × 1145 coordinate system of `captain.webp`.
- `style.css` handles layout, responsive scaling and motion preferences.

## Artwork and fonts

Mint Bear is adapted from the [Mint Bear plugin](https://github.com/nothumancode/plugins/tree/main/mint-bear). The captain illustration uses the face and seated pose references. The octopus was generated as companion artwork, using the captain as a style reference.

Fable Serif, Codex Sans and Codex Mono are from [agenTTF](https://github.com/nothumancode/agenttf). These web fonts are subset to Latin characters, common punctuation and arrows. Keep both SIL Open Font License notices with the web fonts in `fonts/`.
