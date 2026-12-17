# Verdo Elpris

A simple static web app that shows hourly electricity prices (DK1/DK2) from Verdo's public API, finds the cheapest window to charge an EV, and estimates the charging cost. Plain HTML/CSS/JS — no build step, no dependencies.

## Screenshot

![Verdo Elpris — hourly prices and optimal charging window](docs/Screenshot_20261217_123515.png)

![Summary stats — cheapest/most expensive hour, estimated charging cost, and daily average price history](docs/Screenshot_20261217_124118.png)

## Video

[▶ Watch the demo screencast](docs/Screencast_20261217_082824.webm)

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