# doimus-wemo

Belkin WeMo smart plugs, switches, dimmers, and motion sensors via SSDP and SOAP.

## Setup

1. Install plugin: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-wemo", "source": "github", "native": true`
2. Add device IPs in config, or leave empty for auto-discovery via SSDP.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `devices` | string[] | — | Device IPs (one per line, optional — leave empty for auto-discovery) |
| `pollInterval` | int | 10 | Poll interval in seconds |

## Devices

| Model | Type | Capabilities |
|---|---|---|
| WeMo Switch / Mini | switch | `on` |
| WeMo Insight | outlet | `on`, `power`, `energy` |
| WeMo Dimmer | light | `on`, `brightness` |
| WeMo Motion | sensor | `motion` |

## License

MIT — see [LICENSE.md](./LICENSE.md).
Based on [homebridge-wemo](https://github.com/homebridge-plugins/homebridge-wemo) (MIT).