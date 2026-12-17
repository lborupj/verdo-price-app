# Verdo Elpris

A simple static web app that shows hourly electricity prices (DK1/DK2) from Verdo's public API, finds the cheapest window to charge an EV, and estimates the charging cost. Plain HTML/CSS/JS — no build step, no dependencies.

## Screenshot

![App screenshot](docs/screenshot.png)

<!-- TODO: Replace with an actual screenshot of the app (save it as docs/screenshot.png) -->

## Video

<!-- TODO: Add a demo video — e.g. upload docs/demo.mp4 or link a recording -->

_Demo video coming soon._

## Features

- Hourly price chart (00:00 → 06:00 next day) with hover breakdown: spot price, grid tariff, and energy duty
- Optimal charging window highlight, estimated charging cost, and savings vs. the most expensive window
- Daily average price history (up to 14 days back)
- Region switch (West DK1 / East DK2) and toggle for total price incl. taxes

## Run locally

Verdo's API doesn't send CORS headers, so requests go through a small local proxy:

```bash
python3 proxy.py             # start the CORS proxy (or: node proxy.js)
python3 -m http.server 8000  # serve the app
# then open http://localhost:8000
```