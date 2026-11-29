# Twisty

A curvy-road motorcycle route planner that runs in your browser and installs to your phone's home screen.

## What it does
- **Round trips:** pick a start (your GPS, a tap on the map, or a search), a ride length and an optional direction. Twisty scouts several loops, scores each one for curviness, and ranks them. It penalises loops that make you ride the same road twice. Tap **Find more loops** to scout more.
- **A → B:** tap the map to set a start, stops and destination, and drag the pins to adjust them. In Curvy and Extra twisty modes it also tries detours to either side and picks the twistiest route that isn't much longer.
- **Curviness levels:** Quick (main roads are fine), Curvy (no motorways), Extra twisty (no motorways, prefers small back roads). You can also avoid tolls, ferries and unpaved roads.
- **Route colouring:** the line is coloured by road character (straight, flowing, curvy, twisty). Each route also gets a curvy score from 0 to 100.
- **Ride mode:** follows your GPS, shows the next turn and the distance to it, warns when you're off the route, and keeps the screen on.
- **Google Maps export:** opens the route in Google Maps with up to 9 shaping stops that keep it on the twisty roads. Rides over about 130 km are split into parts. In Google Maps, turn on "Avoid highways" in the route options.
- **Coffee & fuel stops:** finds biker cafés, cycling cafés, any café, or fuel along your route or in the map area, using OpenStreetMap. Tap **Add** to work a stop into the route at the right point. **Search Google Maps** opens a "motorcycle cafe" search for the same area.
- **My café lists:** import the Bike & Brew map, MCN Pit Stop, any Google My Maps map, or your Google saved places (KML, KMZ, GPX, GeoJSON or CSV). Imported places show up in stop searches.
- **Save** routes on your device, export a **GPX** file for your sat-nav, or **Share** a link that rebuilds the same route.

## Run it
It's a static site with no build step. Serve the folder over HTTPS (browsers only share GPS on HTTPS or localhost):
- **GitHub Pages:** push this folder to a repo, then Settings → Pages → deploy from branch.
- **Netlify / Cloudflare Pages:** drag and drop the folder.
- **Locally:** `python3 -m http.server` inside this folder, then open http://localhost:8000

On your phone, open the site and choose **Add to Home Screen**.

## Services used (free, no keys)
- Routing: [Valhalla](https://github.com/valhalla/valhalla) motorcycle profile on the FOSSGIS public server (valhalla1.openstreetmap.de). It's meant for light personal use, so the app spaces its requests about a second apart. For heavy use, run your own Valhalla server and change `VALHALLA` in `app.js`.
- Search: Photon by komoot.
- Maps: CARTO Voyager/Dark Matter, OpenTopoMap and OpenStreetMap tiles.
