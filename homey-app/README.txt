Panelkeeper puts your wall tablets in Homey. See each tablet's screen and camera, dim it or turn the screen off, show another page, and start Flows when someone touches it, walks past it, or when it goes offline.

Panelkeeper is free, open-source software that you run yourself: a controller in Docker on your own network manages the tablets, and this app talks only to that controller, never to the internet. Tablets run Linux (x86-64 tablets, from a USB installer) or Android 11 and newer (set up from a QR code) as full-screen kiosks, for example with a Homey dashboard.

Each tablet becomes a device with screen on/off, brightness, battery and charging, the screen as a picture, the camera as live video or a picture, and a motion sensor from person detection. Flow cards show a page, reload it, set the brightness, wake the screen, take a screenshot or a photo, turn person detection on or off, and restart the tablet.

You need a running Panelkeeper controller and an API token from its admin page. Setup guide: https://github.com/thomassidor/panelkeeper
