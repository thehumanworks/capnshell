# Cap’n Shell landing page

This is a standalone static site. Serve this directory as the document root so only the website files are available. From the repository root, run

```sh
python3 -m http.server 3000 --bind 127.0.0.1 --directory site
```

Visit <http://localhost:3000/>. The site uses relative asset URLs and needs no build step or external runtime dependencies.

## Editing

- `index.html` contains the page copy, setup commands and navigation. Check command changes against the repository README.
- `page.js` drives the feature examples, copy buttons, menu and scroll effects. The terminal displays sample sessions. No command is executed.
- `sea.js` draws the swells and spray, positions the boat and animates the eyes and pennant. The overlays use the 1374 × 1145 coordinate system of `captain.webp`.
- `style.css` handles layout, responsive scaling and motion preferences.

## Artwork and fonts

Mint Bear is adapted from the [Mint Bear plugin](https://github.com/nothumancode/plugins/tree/main/mint-bear). The captain illustration uses the face and seated pose references. The octopus was generated as companion artwork, using the captain as a style reference.

Fable Serif, Codex Sans and Codex Mono are from [agenTTF](https://github.com/nothumancode/agenttf). These web fonts are subset to Latin characters, common punctuation and arrows. Keep both SIL Open Font License notices with the web fonts in `fonts/`.
