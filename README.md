# mivport client

A web client for [mivport](https://github.com/Nukifla/mivport), the open
database of places for sailors: browse, search and edit places, reviews and
photos, and moderate. It runs at
[mivport.nukifla.com](https://mivport.nukifla.com). It's plain HTML and JavaScript with [MapLibre GL JS](https://maplibre.org) (5.24.0, from unpkg),
and has no build step.

With [mivport](https://github.com/Nukifla/mivport) checked out next to
this repo:

```sh
cd ../mivport && just up            # API on http://localhost:8080
cd ../mivport-client && just serve
# open http://localhost:8090
```

What you can do with it:

- **Browse the map.** Places show their kind's icon in the group's color,
  over a halo, at every zoom. Full color with a heavier halo means one of
  our places; lighter means the place so far exists only in OSM; grey and
  dashed means deleted. The open place gets a ring and a larger icon. Hover
  for the name, click to open. Icons grow as you zoom in. Icons never hide
  each other: if a group shows at all, all of its places show. Each group
  has its own zoom instead (`GROUP_ZOOMS` in map.js): harbours at every
  zoom, anchorages from 8, services from 10, facilities from 12, shore
  and other from 13. Harbours are drawn on top. Use **Kinds** to filter. The places come from the
  search index below (every place, kept fresh by `/v1/changes`), so
  panning and zooming make no API calls; the map gets only the places in a
  window around the view, so 600 000 places stay smooth; `/v1/places` for the view is used
  only until the index is ready, or if the API has no exports. Edits by
  others show within a minute, your own at once.
- **Search** every place by name or kind (<kbd>/</kbd>, arrow keys, Enter),
  ignoring case and accents ("aero" finds Ærø). The API has no text search,
  so `search.js` downloads the slim search export (`all.search.jsonl.gz`,
  about 14 MB for the whole planet) once per OSM import, keeps it in IndexedDB and follows
  `/v1/changes`; until that is ready, or if the API has no exports, it
  searches the places on the map.
- **Search for a kind.** A query that names a kind from `/v1/kinds`
  ("supermarket", "supermarkets", "super", "toilet", "fuel"; the label or
  the kind's name, word prefixes, singular or plural) or a group
  ("shore", "services") puts a row like **Supermarkets** on top, with how
  many the database has and how many are in view, then the nearest few.
  Choosing it shows only that kind, at every zoom (drawn straight from the
  search index, so no extra API load; from `/v1/places?kind=…` for the
  view until the index is ready), and moves the map to the nearest ones
  unless enough are in view. A chip next to the search box (under the bar
  on a phone) says what is shown; its × or <kbd>Esc</kbd> goes back to
  your Kinds filter, which a focus never changes. So does the "Stop
  showing only …" row in a new search, or the note in Kinds. The focus is
  kept in the address (`#kind=supermarket`, `#kind=group:shore`) for a
  reload; opening a place adds `place=` and closing it keeps the focus.
- **Open a place.** You see its details, the wind-protection rose, the OSM
  tags, reviews and photos. The map moves it out from under the panel.
  Links like `#place=<id>` open a place directly.
- **Log in or create an account**, then:
  - add a place: **Add place** (or <kbd>N</kbd>), click the map, drag the pin
    to adjust; <kbd>Esc</kbd> cancels;
  - edit a place, or add details to an OSM place (this creates a linked place
    of ours, without copying the OSM name or position). The form only
    offers the details `/v1/attrs` allows for the chosen kind: the
    description right under the name, the rest in sections (Berthing or
    Anchoring, Facilities, Fees & payment, Access, Contact & hours);
    sections that don't matter much for the kind wait behind "+ …" until
    used. Fields show only when they apply (payment only for a paid place,
    a fuel price only with that fuel, a currency only with a price). A new
    place starts with every detail not known and sends only what you set;
    hiding a field by changing what it depends on removes its stored value.
    A currency is optional (without one the local currency is assumed) and
    picked from the ISO 4217 codes the browser knows; fuel
    prices show the date they were set. How attributes are presented is
    set in `form.js`; ones it doesn't know still get a field by type;
  - delete a place you made (trusted users and up: any place), or restore one;
  - write a review or upload a photo. The browser does the image work the
    API asks for (`photo.js`): it turns the photo upright and makes the two
    JPEGs it takes, `view` (long edge at most 1600 px) and `thumb` (320 px),
    and sends the time taken and, if you keep it ticked, the position from
    the photo's EXIF. Any image the browser can open works (HEIC only in
    Safari). Photos are always CC BY-SA 4.0, credited to your username;
  - remove your own reviews and photos (a photo is deleted for good), or report someone else's for a
    moderator to decide. Places made by someone else, and OSM-only
    places, get "Request deletion" when the API's `/v1/removal-requests`
    takes `place` (read from its `openapi.yaml`). Moderators and admins
    get Remove instead (for an OSM-only place: a removal request they
    accept at once). Photos of others stay Report for moderators, as
    only admins can delete them.
- **History** shows every revision. Trusted users and moderators can revert
  to an older one.
- **Moderation** (`mod.html`, `mod.js`): for trusted users and up, the
  shield in the bar (desktop) or the button in the account panel opens
  it; others never see it, and the page itself shows nothing to them.
  It has the screens the API's README lists, each only for the role that
  can use it:
  - **Removal requests** (moderators): open, accepted or rejected, with
    the reason; accept (delete the place or review; photos need an admin)
    or reject. Reviews and photos show only their id: the API has no
    lookup of one by id;
  - **Duplicates** (trusted): the OSM import's possible duplicates, both
    on a small map; link or dismiss;
  - **Conflicts** (moderators): the kept and the lost value; keep it or
    switch;
  - **Recent edits** (trusted): `/v1/changes`, newest first by
    changeset (the newest seq is found by probing with `limit=1`). Each
    edit shows the fields it changed, before and after (the before is
    the place's previous revision from its history, fetched when the edit
    scrolls into view; photos show as thumbnails, positions with how far
    they moved). Restore a place to the revision before an edit, or
    (moderators) undo a whole changeset;
  - **Users**: admins see everyone by username, more loading as you
    scroll; going back from a user returns to the same spot. Look up a username: its changesets; for moderators also the role, block state and log, make trusted or contributor, block or
    unblock (moderators only by an admin), with an optional reason.
  Usernames link to the user, changesets to `#changeset/<id>`, places
  open on the map in a new tab.
- **Locate** (bottom right) centers the map on your position. A coarse fix
  (worse than 2 km, e.g. from the IP address) shows just the dot, says
  "Location is approximate", and doesn't zoom in close.
- **Measure** (the ruler button, or <kbd>M</kbd>) a route: click (tap) the
  map to add points, drag one to move it, click the last one or press
  <kbd>Backspace</kbd> to take it away; <kbd>Esc</kbd> or the button again
  ends it. The box shows the total along the great circles, how long it
  takes at your boat speed (in days from 24 hours), and each leg with
  its distance and time. Settings has the unit (NM or km)
  and the boat speed in knots. All in the browser (`measure.js`).
- **Map themes** (the layers button, or Settings). Each is its own map, with
  matching app chrome, place icons and seamarks:
  - **Coastal**: a light, quiet street map with a chart's sea (pale chart
    blue, shallow-water band, crisp coastline, italic water names) and
    full-strength seamarks;
  - **Coastal Dark**: the same, dark;
  - **Chart**: a paper nautical chart, with coastline, shallow-water band
    and chart lettering (OpenFreeMap Positron restyled);
  - **Satellite HD**: Esri World Imagery with roads and labels, sharp to
    street level.

  All themes have square corners on panels, buttons and chips. Until you
  pick one, it is Coastal.
- **Settings** also turns the OpenSeaMap seamarks off or on (also in the
  theme picker), sets the API address, and shows how fresh the OSM data
  is, and links to the privacy, terms and developer (`developers.html`: what
  mivport is, the API and its rules) pages.
- **Feedback** (in Settings): Report a bug, Suggest a feature or Send
  feedback opens the user's email app with a message to mivport@nukifla.com,
  with the page, map view, theme, API, account and browser filled in below.
- **On a phone** the bar is one row (search, and a menu for Kinds, Map
  theme, account and Settings). The panel is a bottom sheet: it opens a
  place at peek (header and actions), drags to half and full on its handle,
  swipes down to close, and the map shifts so the place stays above it.
  Map theme, Measure, Locate and Add place are buttons for the thumb; Add place puts
  a fixed pin over the map: move the map under it and tap Set position (or
  tap the spot). Held sideways, the sheet is a card on the left. All of
  this is in `sheet.js` and `phone.js`.

The login token, settings, map style, kinds filter and last map view are
kept in the browser's localStorage (older theme names are mapped to the
nearest new style). The map is kept flat (no rotation or tilt). All map code
is in `map.js`, the styles are described in `theme.js`.

Map sources (all keyless; the attribution shows what the current style
uses):

- [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles schema,
  data from OpenStreetMap), with its Liberty and Positron styles restyled
  in the browser. Their own POI layers are left out: our places are the
  only POI icons on the map.
- [Esri World Imagery](https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9)
  (Satellite HD): sub-meter imagery.
- [OpenSeaMap](https://www.openseamap.org) seamarks over every style
  (unless switched off in Settings).

Map labels in the Chart style use
mivnav's chart font, "Termes Chart" (upright, for land and places) and
"Termes Chart Italic" (water names, villages and hamlets), served from
`fonts/` as MapLibre glyph PBFs copied from mivnav. It is TeX Gyre Termes
(GUST Font License), merged at glyph level with Noto Sans Medium (SIL Open
Font License 1.1) so other scripts and letters like å, ä, ö fall back to it.
Satellite HD uses Noto Sans (Regular, Bold, Italic)
from OpenFreeMap's glyph server, as its own styles do: a plain sans is what
makes a street map look like one (and OSM Carto itself uses Noto Sans).
Coastal mixes the two (Noto Sans on land, Termes Chart Italic for water
names), and a style has only one glyph source, so Noto Sans Regular and
Bold are also in `fonts/`: OpenFreeMap's PBFs (SIL Open Font License 1.1)
up to U+2FFF, with empty stubs for the CJK ranges above, which MapLibre
draws with a local font anyway. Font licences: [fonts/README.md](fonts/README.md).

`just e2e` runs a browser test in Docker (Chromium with playwright-core). It
needs the API and `just serve` to be running. It creates a test user and test
places in the database you point it at. It opens the page with `?nosw`, so
no service worker gets in between.

## PWA

The client installs as an app (`manifest.webmanifest`, icons in `icons/`;
"Install app" shows in Settings and the phone menu when the browser offers
it). `pwa.js` registers the service worker `sw.js`, which caches:

- the app's own files: pre-cached, network first (the cache only when
  offline), so a change shows on the next reload;
- MapLibre from unpkg and the glyphs in `fonts/`: cache first;
- basemap styles: network first; sprites and OpenFreeMap glyphs: cache
  first;
- map tiles (OpenFreeMap, OpenSeaMap, EOx, Esri) as you view them: cache
  first for 14 days, at most 4000, oldest out first. Nothing is fetched
  ahead, so only areas you have looked at work offline.

It never touches the API (its origin, any `/v1/` or `/exports/` path, any
request with a login token) or anything but GET: editors always see fresh
data. Offline, the app and the cached map still load, and "Offline: can't
reach the API" shows instead of errors.

A changed `sw.js` waits until you tap "Update available, Reload" (bump
`VERSION` in it when the pre-cached file list changes). During development:
open the page with `?nosw` (unregisters the worker and clears its caches,
for as long as the address has it), or use DevTools, Application, Service
workers, "Update on reload" or "Bypass for network".

## Licence

The client is licensed under the GNU General Public License, version 2 only
(see [LICENSE](LICENSE)). The icons are from [Lucide](https://lucide.dev)
(ISC, see [LICENSE-lucide.txt](LICENSE-lucide.txt)); the fonts have their own
licences (see [fonts/README.md](fonts/README.md)).
