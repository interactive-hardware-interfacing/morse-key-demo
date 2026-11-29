# code.py — morse-key-demo, KEY role
#
# Runs on a XIAO ESP32-C3 in CircuitPython with a pushbutton between D1 and
# GND (internal pull-up, no resistor). Every press and release is reported two
# ways at once:
#
#   over USB serial, as a line of JSON — so this board plugged straight into
#   the laptop IS the wired setup;
#   over ESP-NOW, as an 11-byte broadcast — so the same board on a USB bank
#   across the room reaches a bridge (firmware/bridge/code.py).
#
# Over the air every edge carries a sequence number and THIS board's
# millisecond clock, and is sent twice (the bridge drops the duplicate), so
# radio delay doesn't stretch dits and one lost frame doesn't lose the edge.
# Once a second the board also sends its current key state, so a lost release
# can't leave the key stuck down, and the bridge can tell "nobody is keying"
# from "the key board is gone".
#
# The onboard LED mirrors the key. Sound comes from the page, not the board.
#
# Lines to the laptop (see PROTOCOL.md):
#   {"t":"hello","role":"key","proto":2,"mode":"wired","magic":165,"node":1}
#   {"t":"edge","down":true,"ms":12345}      # key pressed (down=true) / released
#
# Timing lives on the PAGE: it turns edges into dits/dahs and letters. The
# firmware just reports clean, debounced edges with millisecond timestamps.

import time
import struct
import sys
import board
import digitalio
import keypad
import wifi
import espnow

CHANNEL = 6
MAGIC = 0xA5               # first byte of every frame; the Firmware tab sets this
NODE_ID = 1                # this key's id; the Firmware tab sets this
MSG_EDGE = 0x50
MSG_STATE = 0x51
HEARTBEAT_S = 1.0
BROADCAST = b"\xff\xff\xff\xff\xff\xff"

def now_ms():
    return time.monotonic_ns() // 1_000_000 & 0xFFFFFFFF

def emit(obj):
    import json
    sys.stdout.write(json.dumps(obj, separators=(",", ":")))
    sys.stdout.write("\n")

# ---- onboard LED mirrors the key ----
try:
    led = digitalio.DigitalInOut(board.LED)
    led.direction = digitalio.Direction.OUTPUT
except Exception:
    led = None

def show(on):
    if led:
        led.value = on

# ---- key button: keypad gives debounced press/release events with good timing ----
keys = keypad.Keys((board.D1,), value_when_pressed=False, pull=True)

# ---- radio: pin the channel, broadcast edges ----
wifi.radio.enabled = True
try:
    wifi.radio.start_ap(ssid="morse-key", channel=CHANNEL)
except Exception as ex:
    print("warning: could not pin channel", CHANNEL, "-", ex)
e = espnow.ESPNow()
peer = espnow.Peer(mac=BROADCAST, channel=CHANNEL)
e.peers.append(peer)

emit({"t": "hello", "role": "key", "proto": 2, "mode": "wired", "magic": MAGIC, "node": NODE_ID})

seq = 0
down = False
next_beat = time.monotonic()

def radio(msg_type, ms, repeat):
    """Wireless path: harmless if no bridge is listening."""
    pkt = struct.pack("<BBBBBHI", MAGIC & 0xFF, 0x02, NODE_ID & 0xFF, msg_type,
                      1 if down else 0, seq & 0xFFFF, ms)
    for _ in range(repeat):
        try:
            e.send(pkt, peer)
        except Exception:
            pass

while True:
    ev = keys.events.get()
    if ev is not None:
        down = ev.pressed
        ms = now_ms()
        show(down)
        # Wired path: straight to the laptop.
        emit({"t": "edge", "down": down, "ms": ms})
        seq += 1
        radio(MSG_EDGE, ms, 2)
        next_beat = time.monotonic() + HEARTBEAT_S
    elif time.monotonic() >= next_beat:
        next_beat = time.monotonic() + HEARTBEAT_S
        radio(MSG_STATE, now_ms(), 1)
    time.sleep(0.001)
