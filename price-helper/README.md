# Twisty price helper

A Cloudflare Worker that keeps your Fuel Finder (GOV.UK) keys private and answers Twisty's
"which petrol stations are near this route, and what do they charge?" requests.

- Keys live only in Cloudflare as secrets (`FF_CLIENT_ID`, `FF_CLIENT_SECRET`).
- Station details refresh hourly and prices every 15 minutes, using Fuel Finder's incremental endpoints.
- Data is stored in a free Cloudflare D1 database bound as `DB`.
- Only `https://ncp333.github.io` may call it. To change that, set a plain variable `ALLOWED_ORIGINS`
  to a comma-separated list.
- `/status` shows how many stations and prices are loaded. The first full load takes about 7 visits to that page.

Fuel prices: Fuel Finder, GOV.UK. Contains public sector information licensed under the Open Government Licence v3.0.
