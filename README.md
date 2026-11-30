# MMM-MySkoda

A [MagicMirror²](https://magicmirror.builders) module for the **official [MyŠkoda Public API](https://public.api.connect.skoda-auto.cz/docs)**.

- **Status view** (all cars): range and fuel level, locked/unlocked, open doors/windows/trunk/bonnet/sunroof, lights, parking heater / air conditioning / ventilation state, window heating, odometer, parking position, and battery/charging for EVs and plug-in hybrids. A section appears only when your car reports that data.
- **Touch controls** (`mode: "touch"`): a compact strip to start and stop the **parking heater**, with a duration and *Heating / Ventilation*. In touch mode the whole module is folded into **one round button** showing your car. A green dot means the heater is running, and an orange or red dot means there is a warning. Tap it to open the status and the controls as a **card in the middle of the screen**, made for a 10" touch tablet. It works like the MMM-Spotify-Sonos overlay. Tap outside the card or on × to close it. It also closes after a minute without use. Cars without a heater get air conditioning or ventilation instead, if they support it.
- **Display mode** (`mode: "display"`): a read-only, mirror-style view for screens without touch. The range (or battery level) is shown as a big number with a thin fuel bar. Below it is a row of small stats (lock, heater, odometer) and the parked address as a dim line.

The module reads the car's `operations` list from the API and only offers controls the car supports. It never sends parameters the car hasn't listed.

> The MyŠkoda Public API is for **personal, non-commercial use only** (Škoda's terms). This module is a personal hobby project and is not affiliated with Škoda Auto.
>

Display mode:
<img width="439" height="265" alt="image" src="https://github.com/user-attachments/assets/a30cb195-4c75-4db8-8a1f-ac4e8761a801" />
Touch Control mode:
<img width="161" height="114" alt="image" src="https://github.com/user-attachments/assets/18581066-7939-43d3-9117-2bfd3a3294c5" />
<img width="352" height="465" alt="image" src="https://github.com/user-attachments/assets/30f7ac36-bdfe-4447-b6bb-3d7cfb72173c" />
<img width="616" height="481" alt="image" src="https://github.com/user-attachments/assets/2deb4105-0696-45e6-a0a5-7a6019a18ce7" />


## Installation

```bash
cd ~/MagicMirror/modules
git clone https://github.com/AndreasHagman/MMM-MySkoda.git
```

No `npm install` is needed to run it. The module has no runtime dependencies and uses Node 20+'s built-in `fetch`.

## Getting an API key

1. Update the MyŠkoda app (8.16 or newer).
2. Create a key in the app: <https://go.skoda.eu/api-keys>. Select the vehicle(s) the key may access.
3. Note the key, your **VIN** (17 characters, shown in the app and on the registration document), and your **S-PIN**, the 4-digit security PIN you chose in the MyŠkoda app. Škoda's API requires it every time the parking heater is *started* (heating or ventilation). Stopping needs no PIN. The module sends it from `config.env` automatically. It is never typed on screen and never reaches the browser, so by default the double tap on Start (`confirmStart`) is what guards against accidental starts. To keep visitors out, set `pinLock: true`: a number pad then asks for the S-PIN (or your own `pinCode`) before the panel opens.

Keys **expire**. The module reads the `X-API-Key-Expires-At` header and shows a warning on the mirror `keyExpiryWarningDays` before that date. To renew, create or update the key in the app.

## Configuration

Keep secrets out of the browser with MagicMirror's built-in secret handling.

`config/config.env` (git-ignored):

```env
SECRET_SKODA_API_KEY=your-key
SECRET_SKODA_VIN=TMBJB9NY5RF999999
SECRET_SKODA_SPIN=1234
```

`config/config.js`:

```js
let config = {
  hideConfigSecrets: true, // the browser only sees **SECRET_…** placeholders
  // …
  modules: [
    {
      module: "MMM-MySkoda",
      position: "top_right",
      config: {
        apiKey: "${SECRET_SKODA_API_KEY}",
        vin: "${SECRET_SKODA_VIN}",
        spin: "${SECRET_SKODA_SPIN}",
        mode: "touch"
      }
    }
  ]
};
```

Plain strings also work, but then the key and S-PIN are visible to anything that can load the mirror page.

| Option | Default | Description |
|---|---|---|
| `apiKey` | – | **Required.** MyŠkoda Public API key. |
| `vin` | – | **Required.** Vehicle identification number. |
| `spin` | – | S-PIN. Required for the parking heater; without it the Start button explains why it can't start. |
| `mode` | `"touch"` | `"touch"` = status and controls, `"display"` = status only. |
| `width` | `420` | Module width: a number in px, or any CSS width. The layout is a two-column tile grid for a tablet column. |
| `collapsed` | `true` | Touch mode: show only the car button until it is tapped. Set to `false` to always show everything. (Old name `controlsCollapsed` still works.) |
| `autoClose` | `60000` | Milliseconds without a tap before the module folds back to the button. `0` = never. (Old name `controlsAutoClose` still works.) |
| `pinLock` | `false` | `true` = tapping the car button first shows a **number pad**, centred on the screen. The panel opens only after the right PIN, so visitors can't start the heater and drain the battery. The PIN is checked on the server, never in the browser. After 5 wrong tries the pad is locked for 5 minutes. |
| `pinCode` | – | PIN for the number pad (4–8 digits). If it is not set, the **S-PIN** is used. Prefer a secret: `pinCode: "${SECRET_SKODA_PANEL_PIN}"`. |
| `toggleImage` | `null` | Image for that button, e.g. a logo you put at `modules/MMM-MySkoda/my-logo.png`. Default: Škoda's render of your car. |
| `exclude` | `[]` | Items to hide, e.g. `["position", "odometer", "plate"]`. Possible values: any section (`fuel`, `locks`, `climate`, `odometer`, `position`, `charging`), plus `header` (name line, display mode only), `plate`, `updated` and `fuelBar`. |
| `sections` | `["fuel","locks","climate","odometer","position","charging"]` | Which status sections to show, and in what order. |
| `showLocation` | `true` | Show the parked address. Set to `false` to keep it off the mirror. |
| `showPlate` | `true` | Show the licence plate under the name. |
| `showImage` | `false` | Show Škoda's render of the car. |
| `defaultDuration` | `20` | Initial heater duration in minutes. |
| `minDuration` / `maxDuration` / `durationStep` | `10` / `60` / `10` | Limits and step size for the − / + buttons. |
| `defaultClimateMode` | `"HEATING"` | `"HEATING"` or `"VENTILATION"`. |
| `confirmStart` | `true` | Require a second tap ("Tap again to start") so you can't start the car by brushing the screen. |
| `updateInterval` | `900000` (15 min) | Status polling interval. The minimum is 5 minutes. |
| `reserveForCommands` | `4` | Requests per hour that automatic refreshes never use, kept free for Start/Stop. |
| `commandRefreshDelays` | `[75000, 180000]` | When to check the car's state after a command. |
| `keyExpiryWarningDays` | `14` | Show a warning this many days before the key expires. |
| `staleAfter` | `21600000` (6 h) | Mark the "updated" time in orange when the car's data is older than this. |

Times use a 24-hour clock unless MagicMirror's global `timeFormat` is `12`. The language follows MagicMirror's global `language` setting. English (`en`) and Norwegian (`nb`) are included.

## How it behaves

- **Rate limit.** Škoda documents about **20 requests per hour** per key/vehicle (subject to change). The module counts its own requests, trusts the `RateLimit-*` headers, honours `Retry-After`, and keeps a reserve for commands. If you press refresh too often, the module tells you when you can refresh again instead of using up the quota.
- **Commands are asynchronous.** The API accepts a command (`202`) but gives no way to track it. The module shows *Starting…* and checks the car's state after 75 s and again after 3 min. If the car still hasn't confirmed, a notice says so.
- **"The vehicle is not accepting requests"** is the car itself refusing the request, for example because it is busy or its 12 V battery is low. It is not your quota, and the module shows the two cases differently.
- **Missing data means unknown.** The API may leave out parts (`errors[]`). The module hides or dims them and never guesses "off" or "closed".
- **Remaining time.** The API reports the heater's state but not when it was started. The countdown is therefore only shown for runs started from this mirror.
- **Shared quota.** All browsers showing the mirror share one connection per VIN, so a second touch client doesn't double the API usage.

## Checking what your car supports

```bash
cd modules/MMM-MySkoda
MYSKODA_API_KEY=... MYSKODA_VIN=TMB... node scripts/probe.js
```

On Windows PowerShell:

```powershell
$env:MYSKODA_API_KEY="..."; $env:MYSKODA_VIN="TMB..."; node scripts/probe.js
```

This uses one request and sends no commands. It prints the operations your car supports (e.g. `startAuxiliaryHeating [startMode]`) and the current climate state. Add `--raw` to print the full response, with the location hidden.

## Development

```bash
npm install   # dev tools only (eslint)
npm test      # node --test
npm run lint
```

## License

MIT
