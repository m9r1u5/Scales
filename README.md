# Scales

Live weight of the blending vats on your phone. The app shows the same screen as the wall mount load cell indicator: the red 6‑digit display, the SP1–SP4 / zero / net / motion lights and the green LCD with pages PG1 (gross, net, tare), PG2 (setpoints) and PG3 (min/max).

**Read only.** Nothing is ever written to the indicators – no calibration, no zero, no tare, no settings. The G/N, DISP and HOLD buttons only change what the phone shows.

## How it fits together

```
 Vat indicators ──RS485 (2 wires, daisy‑chained)──► USB‑to‑RS485 converter ──► Work PC
                                                                              ScalesBridge.exe
                                                                                     │  Wi‑Fi / network
                                                                                     ▼
                                                                            Phones: Scales app
```

A phone can't plug into RS485, so a small program on a PC (**ScalesBridge.exe**) reads every indicator a few times a second and hands the weights to the phones over the network.

## 1. Set up each indicator (once)

On each indicator: **Menu → Communications**

| Setting | Value |
|---|---|
| Address | 1 for VAT 1, 2 for VAT 2 … (every indicator on the cable must be different) |
| RS485 → Protocol | MODBUS RTU |
| Baud | 9600 |
| Data bits / Parity / Stop bits | 8 / NONE / 1 |

If the RS485 port is already used for something else (e.g. a big remote display), check with the installer first – the RS232 port can also be used for one indicator.

## 2. Wiring

* USB‑to‑RS485 converter on the PC (any FTDI / CH340 type, available from local electronics suppliers).
* Run one twisted, screened pair from the converter **A/B** to the **A/B (RS485)** terminals of the first indicator, then on to the next one (daisy chain, not a star). Up to 1200 m.
* Fit the 120 Ω termination jumper (J2) on the **last** indicator on the cable only. Screen earthed at one end only.
* Alternative: an RS485‑to‑Ethernet converter on the network (`"type": "tcp-rtu"` in scales.json) – then no USB cable to the PC is needed.

## 3. Run the bridge on the PC

Double‑click **ScalesBridge.exe**. With nothing set up it runs in demo mode and opens the screen in your browser.
Then open ⚙ **Settings → Connection** on the PC and choose the protocol:

* **Each vat has its own network display**: one row per vat with its IP address, MAC address, port 502 and Unit ID. **Scan network** lists every device on the network (IP, MAC, and whether it answers Modbus) so you can pick which display belongs to which vat. If a display gets a new IP address, the PC program finds it again by its MAC address and remembers the new IP.
* **Modbus RTU – RS485 (COM port)**: USB‑to‑RS485 converter on the PC
* **Modbus TCP (network)**: an indicator with a network port, or a Modbus TCP‑to‑RTU gateway (Unit ID = indicator address)
* **Modbus RTU over TCP**: RS485‑to‑Ethernet converter in transparent mode
* **Demo**: simulated vats

Add one row per vat with its address and press **Save connection**. It starts reading straight away, no restart needed. To allow changes from phones (handy for fault finding in the plant), set an **Admin password for phones** in Settings on the PC. Phones then unlock the Connection section with that password. Each vat shows live status (reading OK / no reply, good and failed reads).

### Setting it up by hand (optional)

1. Download **ScalesBridge.exe** and **scales.example.json** from the [latest release](../../releases/latest).
2. Put them in a folder, e.g. `C:\Scales`. Rename `scales.example.json` to `scales.json`.
3. Open `scales.json` in Notepad: set the **COM port** (Device Manager → Ports) and the **name and address** of every vat.
4. Double‑click **ScalesBridge.exe**. When Windows Firewall asks, tick **Private networks** and click **Allow** (otherwise phones can't connect).
5. The window shows each vat's weight and the address to use on the phones, e.g. `http://192.168.1.20:8090`.

Try it without any hardware: open a Command Prompt in the folder and run `ScalesBridge.exe --demo`.

To start it automatically, put a shortcut to ScalesBridge.exe in `shell:startup`.

## 4. Phones

* **Android:** install **Scales.apk** from the [latest release](../../releases/latest). Open ⚙ Settings, type the bridge address (e.g. `192.168.1.20:8090`), tap **Test connection**, then **Save**.
* **iPhone:** in Safari open the bridge address (e.g. `http://192.168.1.20:8090`), then Share → **Add to Home Screen**.
* **Demo mode** in Settings shows three simulated vats so you can see the app before anything is wired.
* Tap a vat name at the top, or swipe the display left/right, to change vat. The ▦ button shows all vats at once.
* **Update** in Settings downloads the newest APK.

The phone must be on the same network as the PC (work Wi‑Fi). Viewing from mobile data is a later step.

## Movements and reconciliation

The PC program watches every vat. When a vat's weight rises and settles again, that is a **pumped in** movement; when it drops and settles, it is **decanted**. Every movement is saved on the PC (`data\vat1`, `data\vat2` … next to ScalesBridge.exe), with one weight reading per minute for the daily opening and closing figures.

* **Movements** tab: everything pumped in and decanted, per vat or all vats, for today / yesterday / this week / this month or any dates. Tap a movement to add a note (batch number, product, where it went). Export to Excel (CSV) or PDF.
* **Reconcile** tab: per day, week or month – opening + pumped in − decanted = expected, against the actual weight. A big variance means product moved that wasn't recorded (or the PC program was off).
* Settings → Connection → **Movement tracking**: smallest movement, steady band and steady time.

The PC program must be running to record movements; while it is off, a change is added as one movement marked "while the PC program was off".

## Building

Every push to `main` runs **.github/workflows/build.yml**, which builds `Scales.apk` and `ScalesBridge.exe` and publishes them as a new release. The version number is `1.0.<build number>`.

```
app/        phone app (HTML/JS) + Capacitor config for the APK
bridge/     ScalesBridge (C#, .NET 8) – Modbus RTU / TCP reader + small web server
```

### Registers used (function 03, read holding registers only)

| Indicator | Registers |
|---|---|
| Wall mount RS485 indicator (`"driver": "wall"`) | 418 tare, 420 gross, 422 net, 424 min, 426 max (32‑bit), 400 unit, 401 decimal point, 417 motion band, 50/70/90/110 setpoints 1–4, 0–3 model/firmware |
| GMT‑H2 (`"driver": "gmt"`) | 10 gross, 12 net, 14 tare (32‑bit), 100 unit, 102 decimal point |

SP lights on the phone are worked out from the setpoint values and modes; they don't include hysteresis or on/off delays.
