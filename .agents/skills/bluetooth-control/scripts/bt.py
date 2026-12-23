#!/usr/bin/env python3
"""bluetooth-control — scan, connect and control Bluetooth devices (BLE + Classic) on Windows.

All commands print a single JSON object to stdout. Exit code 0 = success, 1 = failure.
Run `bt.py <command> -h` for details on any command.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
# Host integrations (NextBot) can redirect state (aliases / presets) to a data dir:
#   BT_DATA_DIR=<dir>   -> aliases.json & presets.json live there instead of <skill>/data
DATA_DIR = Path(os.environ.get("BT_DATA_DIR") or (SKILL_DIR / "data"))
ALIAS_FILE = DATA_DIR / "aliases.json"
PRESET_FILE = DATA_DIR / "presets.json"

BASE_UUID = "{:08x}-0000-1000-8000-00805f9b34fb"
SPP_UUID = "00001101-0000-1000-8000-00805f9b34fb"
CLASSIC_AQS = 'System.Devices.Aep.ProtocolId:="{e0cbf06c-cd8b-4647-bb8a-263b43f0f974}"'
CLASSIC_PROPS = [
    "System.Devices.Aep.DeviceAddress",
    "System.Devices.Aep.SignalStrength",
    "System.Devices.Aep.IsPaired",
    "System.Devices.Aep.IsConnected",
    "System.ItemNameDisplay",
]

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


class BtError(Exception):
    pass


# --------------------------------------------------------------------------- helpers


def out(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except Exception as e:
        raise BtError(f"cannot read {path}: {e}")


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def norm_addr(s: str) -> str | None:
    s = (s or "").strip().lower().replace("-", ":")
    if re.fullmatch(r"([0-9a-f]{2}:){5}[0-9a-f]{2}", s):
        return s.upper()
    h = re.sub(r"0x|:|[-_]", "", s)
    if re.fullmatch(r"[0-9a-f]{12}", h):
        return ":".join(h[i : i + 2] for i in range(0, 12, 2)).upper()
    return None


def addr_from_id(dev_id) -> str | None:
    try:
        s = str(dev_id or "")
    except Exception:
        return None
    m = re.search(r"([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})$", s)
    return m.group(1).upper() if m else None


def addr_to_int(addr: str) -> int:
    return int(addr.replace(":", ""), 16)


def norm_uuid(s: str) -> str:
    s = (s or "").strip().lower().replace("0x", "")
    if re.fullmatch(r"[0-9a-f]{4}", s):
        return BASE_UUID.format(int(s, 16))
    if re.fullmatch(r"[0-9a-f]{8}", s):
        return BASE_UUID.format(int(s, 16))
    try:
        return str(uuid.UUID(s))
    except Exception:
        raise BtError(f"invalid UUID: {s!r}")


def parse_hex(s: str) -> bytes:
    t = re.sub(r"0x", "", s, flags=re.I)
    t = re.sub(r"[\s,:\-_]+", "", t)
    if len(t) % 2 or not re.fullmatch(r"[0-9a-fA-F]*", t):
        raise BtError(f"invalid hex string: {s!r}")
    return bytes.fromhex(t)


def text_of(b: bytes) -> str | None:
    try:
        s = b.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if s and all(ch.isprintable() or ch in "\r\n\t" for ch in s):
        return s
    return None


def _get(props, key):
    try:
        return props[key]
    except Exception:
        return None


def _to_int(v):
    try:
        return int(v)
    except Exception:
        return None


def _to_bool(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, int):
        return bool(v)
    return None


def resolve_target(target: str) -> dict:
    """Resolve an address or saved alias into {'address': ..., 'name': ...}."""
    addr = norm_addr(target)
    if addr:
        return {"address": addr, "name": None}
    aliases = load_json(ALIAS_FILE, {})
    key = (target or "").strip().lower()
    for name, info in aliases.items():
        if name.lower() == key or str(info.get("name", "")).lower() == key:
            return {"address": info["address"], "name": info.get("name", name)}
    raise BtError(
        f"unknown device {target!r}: pass a Bluetooth address (AA:BB:CC:DD:EE:FF) "
        f"or an alias from `aliases`. Run `scan` first to find nearby devices."
    )


def _payload(a, required: bool = True) -> bytes:
    hexs = getattr(a, "hex", None)
    text = getattr(a, "text", None)
    if hexs is not None and text is not None:
        raise BtError("use either --hex or --text, not both")
    if hexs is not None:
        return parse_hex(hexs)
    if text is not None:
        return text.encode("utf-8")
    if required:
        raise BtError("provide --hex or --text")
    return b""


# --------------------------------------------------------------------------- BLE


async def ble_connect(target: str, timeout: float = 12.0):
    from bleak import BleakClient

    info = resolve_target(target)
    last = None
    for attempt in range(2):
        client = BleakClient(info["address"], timeout=timeout)
        try:
            await client.connect()
            await asyncio.sleep(0.3)  # let Windows finish GATT discovery
            _ = client.services  # raises if discovery failed
            return client
        except Exception as e:  # noqa: BLE001
            last = e
            try:
                await client.disconnect()
            except Exception:
                pass
            if attempt == 0:
                await asyncio.sleep(0.5)
    raise BtError(f"BLE connect failed for {info['address']}: {type(last).__name__}: {last}")


def find_char(client, spec: str):
    """Find a characteristic by uuid ('ffe1') or 'service/char' ('ffe0/ffe1')."""
    spec = (spec or "").strip()
    if "/" in spec:
        svc_s, ch_s = spec.split("/", 1)
        svc_u, ch_u = norm_uuid(svc_s), norm_uuid(ch_s)
        for svc in client.services:
            if norm_uuid(svc.uuid) == svc_u:
                for ch in svc.characteristics:
                    if norm_uuid(ch.uuid) == ch_u:
                        return ch
        raise BtError(f"characteristic {spec!r} not found; run `info` to list services/characteristics")
    ch_u = norm_uuid(spec)
    matches = [
        (svc, ch)
        for svc in client.services
        for ch in svc.characteristics
        if norm_uuid(ch.uuid) == ch_u
    ]
    if not matches:
        raise BtError(
            f"characteristic {spec!r} not found; run `info` to list services/characteristics"
        )
    if len(matches) > 1:
        hint = ", ".join(f"{svc.uuid}/{ch.uuid}" for svc, ch in matches)
        raise BtError(f"characteristic {spec!r} is ambiguous; use service/char: {hint}")
    return matches[0][1]


async def classic_scan(timeout: float) -> list:
    from winrt.windows.devices.enumeration import DeviceInformation

    found: dict[str, dict] = {}

    def absorb(info_id, name, props):
        raw = _get(props, "System.Devices.Aep.DeviceAddress")
        try:
            raw = str(raw) if raw is not None else ""
        except Exception:
            raw = ""
        addr = norm_addr(raw) or addr_from_id(info_id)
        if not addr:
            return
        rec = found.setdefault(
            addr,
            {"address": addr, "transport": "classic", "name": None, "rssi": None, "paired": False, "connected": False},
        )
        if name:
            rec["name"] = name
        rssi = _to_int(_get(props, "System.Devices.Aep.SignalStrength"))
        if rssi is not None:
            rec["rssi"] = rssi
        paired = _to_bool(_get(props, "System.Devices.Aep.IsPaired"))
        if paired is not None:
            rec["paired"] = paired
        conn = _to_bool(_get(props, "System.Devices.Aep.IsConnected"))
        if conn is not None:
            rec["connected"] = conn

    def on_added(sender, info):
        try:
            absorb(info.id, info.name, info.properties)
        except Exception:
            pass

    def on_updated(sender, upd):
        try:
            absorb(upd.id, None, upd.properties)
        except Exception:
            pass

    try:
        watcher = DeviceInformation.create_watcher(CLASSIC_AQS, CLASSIC_PROPS)
    except Exception as e:  # noqa: BLE001
        raise BtError(f"cannot start classic Bluetooth watcher: {e}")
    watcher.add_added(on_added)
    watcher.add_updated(on_updated)
    watcher.start()
    try:
        await asyncio.sleep(timeout)
    finally:
        try:
            watcher.stop()
        except Exception:
            pass
    devices = list(found.values())
    devices.sort(key=lambda d: (d["rssi"] is None, -(d["rssi"] or 0)))
    return devices


async def cmd_scan(a):
    result: dict = {"ok": True}
    if a.transport in ("ble", "both"):
        try:
            from bleak import BleakScanner
        except ModuleNotFoundError as e:
            raise BtError(f"missing python package `{e.name}` - run: <python> -m pip install -r scripts/requirements.txt")
        found = await BleakScanner.discover(timeout=a.timeout, return_adv=True)
        devs = []
        for addr, (dev, adv) in found.items():
            name = (getattr(adv, "local_name", None) or dev.name or None) if adv else (dev.name or None)
            if a.named and not name:
                continue
            devs.append(
                {
                    "address": addr.upper(),
                    "transport": "ble",
                    "name": name,
                    "rssi": getattr(adv, "rssi", None) if adv else None,
                    "manufacturer_data": {str(k): bytes(v).hex() for k, v in (getattr(adv, "manufacturer_data", None) or {}).items()},
                    "service_uuids": list(getattr(adv, "service_uuids", None) or []),
                    "service_data": {str(k): bytes(v).hex() for k, v in (getattr(adv, "service_data", None) or {}).items()},
                    "tx_power": getattr(adv, "tx_power", None) if adv else None,
                }
            )
        devs.sort(key=lambda d: (d["rssi"] is None, -(d["rssi"] or -999)))
        result["ble"] = devs
    if a.transport in ("classic", "both"):
        result["classic"] = await classic_scan(a.timeout)
    return result


async def cmd_paired(a):
    from winrt.windows.devices.enumeration import DeviceInformation
    from winrt.windows.devices.bluetooth import BluetoothDevice, BluetoothLEDevice

    props = [
        "System.Devices.Aep.DeviceAddress",
        "System.Devices.Aep.SignalStrength",
        "System.Devices.Aep.IsPaired",
        "System.Devices.Aep.IsConnected",
    ]
    devices = []
    seen = set()
    for transport, selector in (
        ("classic", BluetoothDevice.get_device_selector()),
        ("ble", BluetoothLEDevice.get_device_selector()),
    ):
        try:
            col = await DeviceInformation.find_all_async(selector, props)
        except Exception:
            continue
        for d in col:
            addr = addr_from_id(_get(d.properties, "System.Devices.Aep.DeviceAddress")) or addr_from_id(d.id)
            if not addr or (addr, transport) in seen:
                continue
            seen.add((addr, transport))
            paired = _to_bool(_get(d.properties, "System.Devices.Aep.IsPaired"))
            if paired is None:
                try:
                    paired = bool(d.pairing.is_paired)
                except Exception:
                    paired = None
            devices.append(
                {
                    "address": addr,
                    "transport": transport,
                    "name": d.name or None,
                    "paired": paired,
                    "connected": _to_bool(_get(d.properties, "System.Devices.Aep.IsConnected")),
                    "rssi": _to_int(_get(d.properties, "System.Devices.Aep.SignalStrength")),
                }
            )
    return {"ok": True, "devices": devices}


async def cmd_info(a):
    client = await ble_connect(a.target, a.timeout)
    try:
        services = []
        for svc in client.services:
            chars = []
            for ch in svc.characteristics:
                item = {
                    "uuid": ch.uuid,
                    "handle": ch.handle,
                    "properties": list(ch.properties),
                }
                if getattr(ch, "description", None):
                    item["description"] = str(ch.description)
                if ch.descriptors:
                    item["descriptors"] = [str(d.uuid) for d in ch.descriptors]
                if a.values and "read" in ch.properties:
                    try:
                        b = bytes(await client.read_gatt_char(ch))
                        item["value_hex"] = b.hex()
                        item["value_text"] = text_of(b)
                    except Exception as e:  # noqa: BLE001
                        item["value_error"] = f"{type(e).__name__}: {e}"
                chars.append(item)
            services.append(
                {
                    "uuid": svc.uuid,
                    "handle": svc.handle,
                    "description": str(getattr(svc, "description", "") or ""),
                    "characteristics": chars,
                }
            )
        return {
            "ok": True,
            "address": client.address,
            "name": client.name,
            "mtu": getattr(client, "mtu_size", None),
            "services": services,
        }
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


async def cmd_read(a):
    client = await ble_connect(a.target, a.timeout)
    try:
        ch = find_char(client, a.char)
        b = bytes(await client.read_gatt_char(ch))
        return {"ok": True, "address": client.address, "char": ch.uuid, "hex": b.hex(), "text": text_of(b), "len": len(b)}
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


async def cmd_write(a):
    data = _payload(a)
    client = await ble_connect(a.target, a.timeout)
    try:
        ch = find_char(client, a.char)
        props = [str(p).lower() for p in ch.properties]
        if a.no_response:
            response = False
        elif "write-without-response" in props and "write" not in props:
            response = False
        else:
            response = True
        await client.write_gatt_char(ch, data, response=response)
        return {
            "ok": True,
            "address": client.address,
            "char": ch.uuid,
            "sent_hex": data.hex(),
            "sent_len": len(data),
            "response": response,
        }
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


async def cmd_notify(a):
    client = await ble_connect(a.target, a.timeout)
    events: list[dict] = []
    t0 = time.monotonic()

    def cb(sender, data):
        b = bytes(data)
        events.append({"t": round(time.monotonic() - t0, 3), "hex": b.hex(), "text": text_of(b)})

    try:
        ch = find_char(client, a.char)
        await client.start_notify(ch, cb)
        try:
            await asyncio.sleep(a.duration)
        finally:
            try:
                await client.stop_notify(ch)
            except Exception:
                pass
        return {"ok": True, "address": client.address, "char": ch.uuid, "duration": a.duration, "events": events}
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


# --------------------------------------------------------------------------- Classic


async def classic_device(addr: str):
    from winrt.windows.devices.bluetooth import BluetoothDevice

    dev = await BluetoothDevice.from_bluetooth_address_async(addr_to_int(addr))
    if dev is None:
        raise BtError(
            f"classic Bluetooth device {addr} not found. Pair it first (`pair {addr}`) or "
            f"scan for it (`scan --transport classic`)."
        )
    return dev


async def cmd_pair(a):
    from winrt.windows.devices.enumeration import DevicePairingKinds, DevicePairingProtectionLevel

    info = resolve_target(a.target)
    addr = info["address"]
    dev = await classic_device(addr)
    base = {"address": addr, "name": dev.name or info.get("name")}
    p = dev.device_information.pairing
    if p.is_paired:
        return {"ok": True, "already_paired": True, **base}
    if not p.can_pair:
        raise BtError(
            "device reports can_pair=false: make sure it is powered on, in range and "
            "in pairing / discoverable mode (green blinking LED for HC-05/HC-06), then retry"
        )
    remove_token = None
    custom = None
    try:
        if a.pin:
            custom = p.custom

            def on_req(sender, req):
                try:
                    req.accept(a.pin)
                except Exception:
                    pass

            remove_token = custom.add_pairing_requested(on_req)
            coro = custom.pair_async(
                DevicePairingKinds.PROVIDE_PIN | DevicePairingKinds.CONFIRM_ONLY,
                DevicePairingProtectionLevel.DEFAULT,
            )
        else:
            coro = p.pair_async()
        try:
            res = await asyncio.wait_for(coro, timeout=a.timeout)
        except asyncio.TimeoutError:
            raise BtError(
                f"pairing timed out after {a.timeout}s: the device did not answer. Put it in pairing mode and retry "
                f"(classic SPP modules usually need --pin 1234)."
            )
        status = getattr(res.status, "name", str(res.status))
        ok = status == "PAIRED"
        return {"ok": ok, "status": status, "paired": bool(p.is_paired), **base}
    finally:
        if custom is not None and remove_token is not None:
            try:
                custom.remove_pairing_requested(remove_token)
            except Exception:
                pass


async def cmd_unpair(a):
    info = resolve_target(a.target)
    addr = info["address"]
    dev = await classic_device(addr)
    p = dev.device_information.pairing
    if not p.is_paired:
        return {"ok": True, "already_unpaired": True, "address": addr}
    res = await p.unpair_async()
    status = getattr(res.status, "name", str(res.status))
    ok = status in ("UNPAIRED", "ALREADY_UNPAIRED")
    return {"ok": ok, "status": status, "address": addr}


async def cmd_rfcomm(a):
    from winrt.windows.devices.bluetooth import BluetoothCacheMode
    from winrt.windows.devices.bluetooth.rfcomm import RfcommServiceId
    from winrt.windows.networking.sockets import StreamSocket
    from winrt.windows.storage.streams import DataReader, DataWriter, InputStreamOptions

    info = resolve_target(a.target)
    addr = info["address"]
    dev = await classic_device(addr)
    svc_uuid = norm_uuid(a.uuid)
    res = await dev.get_rfcomm_services_for_id_async(
        RfcommServiceId.from_uuid(uuid.UUID(svc_uuid)), BluetoothCacheMode.UNCACHED
    )
    svcs = []
    try:
        if int(res.error) == 0 and res.services is not None:
            svcs = list(res.services)
    except Exception:
        svcs = []
    if not svcs:
        avail = []
        try:
            allres = await dev.get_rfcomm_services_async()
            if int(allres.error) == 0 and allres.services is not None:
                avail = [str(s.service_id.uuid) for s in allres.services]
        except Exception:
            pass
        raise BtError(
            f"no RFCOMM service {svc_uuid} on {addr}; available services: {avail or 'none'}. "
            f"The device must be paired and powered on (use `pair` first)."
        )
    svc = svcs[0]
    sock = StreamSocket()
    try:
        await asyncio.wait_for(sock.connect_async(svc.connection_host_name, svc.connection_service_name), timeout=a.timeout)
    except asyncio.TimeoutError:
        raise BtError(f"RFCOMM connect timed out after {a.timeout}s (is the device powered on and in range?)")

    payload = _payload(a, required=False)
    try:
        if payload:
            w = DataWriter(sock.output_stream)
            w.write_bytes(payload)
            await w.store_async()

        loop = asyncio.get_running_loop()
        reader = DataReader(sock.input_stream)
        reader.input_stream_options = InputStreamOptions.PARTIAL
        chunks = []
        listen = a.listen if a.listen is not None else (a.read_timeout if payload else max(a.read_timeout, 3.0))
        end = loop.time() + listen
        while True:
            remain = end - loop.time()
            if remain <= 0:
                break
            try:
                n = await asyncio.wait_for(reader.load_async(2048), timeout=min(a.read_timeout, remain))
            except asyncio.TimeoutError:
                break
            if n <= 0:
                break
            chunks.append(bytes(reader.read_buffer(n)))
        rec = b"".join(chunks)
        return {
            "ok": True,
            "address": addr,
            "service": svc_uuid,
            "sent_hex": payload.hex() if payload else None,
            "received_hex": rec.hex(),
            "received_text": text_of(rec),
            "received_len": len(rec),
        }
    finally:
        try:
            sock.close()
        except Exception:
            pass


# --------------------------------------------------------------------------- aliases / presets


def cmd_alias(a):
    name = a.name.strip()
    if not name:
        raise BtError("alias name is empty")
    addr = norm_addr(a.target)
    if not addr:
        raise BtError("alias target must be a Bluetooth address (AA:BB:CC:DD:EE:FF)")
    aliases = load_json(ALIAS_FILE, {})
    aliases[name] = {"name": name, "address": addr, "saved_at": time.strftime("%Y-%m-%d %H:%M:%S")}
    save_json(ALIAS_FILE, aliases)
    return {"ok": True, "alias": name, "address": addr}


def cmd_aliases(a):
    aliases = load_json(ALIAS_FILE, {})
    return {"ok": True, "aliases": aliases}


def cmd_forget(a):
    aliases = load_json(ALIAS_FILE, {})
    key = a.name.strip().lower()
    removed = [k for k in aliases if k.lower() == key]
    for k in removed:
        del aliases[k]
    if removed:
        save_json(ALIAS_FILE, aliases)
    return {"ok": bool(removed), "removed": removed, "aliases": aliases}


def cmd_presets(a):
    presets = load_json(PRESET_FILE, {})
    return {
        "ok": True,
        "file": str(PRESET_FILE),
        "presets": {k: {"device": v.get("device"), "desc": v.get("desc"), "steps": len(v.get("steps") or [])} for k, v in presets.items()},
    }


def _step_data(st: dict) -> bytes:
    if "hex" in st:
        return parse_hex(st["hex"])
    if "text" in st:
        return str(st["text"]).encode("utf-8")
    raise BtError(f"step has neither hex nor text: {st}")


async def cmd_run(a):
    presets = load_json(PRESET_FILE, {})
    if a.preset not in presets:
        raise BtError(f"preset {a.preset!r} not found in {PRESET_FILE}; available: {list(presets)}")
    p = presets[a.preset]
    target = p.get("device") or p.get("address")
    if not target:
        raise BtError("preset needs 'device' (alias or address)")
    steps = p.get("steps") or []
    client = await ble_connect(target, a.timeout)
    log = []
    try:
        for i, st in enumerate(steps):
            if "write" in st:
                ch = find_char(client, st["write"])
                data = _step_data(st)
                props = [str(x).lower() for x in ch.properties]
                response = st.get("response")
                if response is None:
                    response = not ("write-without-response" in props and "write" not in props)
                await client.write_gatt_char(ch, data, response=bool(response))
                entry = {"step": i, "write": ch.uuid, "hex": data.hex()}
                if st.get("wait"):
                    await asyncio.sleep(float(st["wait"]))
                log.append(entry)
            elif "read" in st:
                ch = find_char(client, st["read"])
                b = bytes(await client.read_gatt_char(ch))
                log.append({"step": i, "read": ch.uuid, "hex": b.hex(), "text": text_of(b)})
            elif "notify" in st:
                ch = find_char(client, st["notify"])
                dur = float(st.get("duration", 2.0))
                ev: list[dict] = []
                t0 = time.monotonic()

                def cb(sender, data, ev=ev, t0=t0):
                    b = bytes(data)
                    ev.append({"t": round(time.monotonic() - t0, 3), "hex": b.hex(), "text": text_of(b)})

                await client.start_notify(ch, cb)
                try:
                    await asyncio.sleep(dur)
                finally:
                    try:
                        await client.stop_notify(ch)
                    except Exception:
                        pass
                log.append({"step": i, "notify": ch.uuid, "events": ev})
            elif "wait" in st:
                await asyncio.sleep(float(st["wait"]))
                log.append({"step": i, "wait": st["wait"]})
            else:
                log.append({"step": i, "error": "unknown step", "step_def": st})
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass
    return {"ok": True, "preset": a.preset, "device": target, "log": log}


# --------------------------------------------------------------------------- CLI


def build_parser():
    p = argparse.ArgumentParser(prog="bt.py", description="Bluetooth control CLI (BLE + Classic) for agents. Outputs JSON.")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("scan", help="Scan nearby Bluetooth devices")
    s.add_argument("--transport", choices=["ble", "classic", "both"], default="ble")
    s.add_argument("--timeout", type=float, default=8.0)
    s.add_argument("--named", action="store_true", help="BLE only: hide devices without a name")
    s.set_defaults(fn=cmd_scan)

    s = sub.add_parser("paired", help="List already paired devices (classic + BLE)")
    s.set_defaults(fn=cmd_paired)

    s = sub.add_parser("info", help="Connect over BLE and list GATT services / characteristics")
    s.add_argument("target", help="address or alias")
    s.add_argument("--values", action="store_true", help="also read readable characteristics")
    s.add_argument("--timeout", type=float, default=12.0)
    s.set_defaults(fn=cmd_info)

    s = sub.add_parser("read", help="Read a BLE GATT characteristic")
    s.add_argument("target")
    s.add_argument("char", help="characteristic uuid (ffe2) or service/char (ffe0/ffe2)")
    s.add_argument("--timeout", type=float, default=12.0)
    s.set_defaults(fn=cmd_read)

    s = sub.add_parser("write", help="Write a BLE GATT characteristic")
    s.add_argument("target")
    s.add_argument("char")
    g = s.add_mutually_exclusive_group(required=True)
    g.add_argument("--hex", help='hex bytes, e.g. "7e0404f00001ff00ef"')
    g.add_argument("--text", help="utf-8 text")
    s.add_argument("--no-response", action="store_true", help="force write-without-response")
    s.add_argument("--timeout", type=float, default=12.0)
    s.set_defaults(fn=cmd_write)

    s = sub.add_parser("notify", help="Subscribe to BLE notifications for N seconds")
    s.add_argument("target")
    s.add_argument("char")
    s.add_argument("--duration", type=float, default=10.0)
    s.add_argument("--timeout", type=float, default=12.0)
    s.set_defaults(fn=cmd_notify)

    s = sub.add_parser("pair", help="Pair a classic Bluetooth device")
    s.add_argument("target")
    s.add_argument("--pin", help="PIN for legacy pairing (HC-05/HC-06: 1234 or 0000)")
    s.add_argument("--timeout", type=float, default=30.0)
    s.set_defaults(fn=cmd_pair)

    s = sub.add_parser("unpair", help="Remove pairing of a classic Bluetooth device")
    s.add_argument("target")
    s.set_defaults(fn=cmd_unpair)

    s = sub.add_parser("rfcomm", help="Send/receive bytes over a classic RFCOMM (SPP) service")
    s.add_argument("target")
    s.add_argument("--uuid", default=SPP_UUID, help="RFCOMM service uuid (default: SPP 00001101-...)")
    g = s.add_mutually_exclusive_group()
    g.add_argument("--hex")
    g.add_argument("--text")
    s.add_argument("--read-timeout", type=float, default=2.0, help="seconds to wait for one read before giving up")
    s.add_argument("--listen", type=float, default=None, help="total seconds to keep listening after sending")
    s.add_argument("--timeout", type=float, default=15.0, help="connect timeout")
    s.set_defaults(fn=cmd_rfcomm)

    s = sub.add_parser("alias", help="Save an alias for a device address")
    s.add_argument("name")
    s.add_argument("target")
    s.set_defaults(fn=cmd_alias)

    s = sub.add_parser("aliases", help="List saved aliases")
    s.set_defaults(fn=cmd_aliases)

    s = sub.add_parser("forget", help="Delete a saved alias")
    s.add_argument("name")
    s.set_defaults(fn=cmd_forget)

    s = sub.add_parser("run", help="Run a preset (BLE command sequence in data/presets.json)")
    s.add_argument("preset")
    s.add_argument("--timeout", type=float, default=12.0)
    s.set_defaults(fn=cmd_run)

    s = sub.add_parser("presets", help="List presets in data/presets.json")
    s.set_defaults(fn=cmd_presets)

    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        res = args.fn(args)
        if asyncio.iscoroutine(res):
            res = asyncio.run(res)
    except BtError as e:
        out({"ok": False, "error": str(e)})
        return 1
    except ModuleNotFoundError as e:
        out(
            {
                "ok": False,
                "error": f"missing python package `{e.name}`",
                "hint": "install dependencies: <python> -m pip install -r scripts/requirements.txt",
            }
        )
        return 1
    except KeyboardInterrupt:
        return 130
    except Exception as e:  # noqa: BLE001
        out({"ok": False, "error": f"{type(e).__name__}: {e}"})
        return 1
    out(res)
    return 0 if (not isinstance(res, dict) or res.get("ok", True)) else 1


if __name__ == "__main__":
    sys.exit(main())