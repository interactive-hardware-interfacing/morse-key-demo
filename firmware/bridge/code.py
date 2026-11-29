# code.py — morse-key-demo, BRIDGE role (receive only)
#
# Runs on a XIAO ESP32-C3 in CircuitPython, plugged into the laptop. Nothing
# is wired to it: it listens for packets from the key board over ESP-NOW and
# forwards each key edge to the laptop as a line of JSON. The onboard LED
# mirrors the remote key. Sound comes from the page, not the board.
#
# The other board runs firmware/key/code.py. Install either from the page's
# Firmware tab; the role is fixed by which file is on the board.
#
# Lines to the laptop (see PROTOCOL.md):
#   {"t":"hello","role":"bridge","proto":2,"mode":"wireless","magic":165,"node":1}
#   {"t":"edge","down":true,"ms":12345,"seq":7}   key pressed / released; ms is the KEY's clock
#   {"t":"edge","down":false,"ms":12999,"seq":8,"late":true}   a release found by the heartbeat
#   {"t":"idle","ms":12345}                        no packet from the key for 3 s: it's off or out of range
#   {"t":"cfg","magic":165,"node":1}               answer to MAGIC / NODE / CFG?
#   {"t":"stats","ignored":0,"lost":0,"overflow":0}   every 2 s
#
# Page -> bridge: MAGIC <0-255> · NODE <0-255> (0 = any key) · CFG?
#
# Timing lives on the PAGE: it turns edges into dits/dahs and letters. Each
# edge carries the key board's own timestamp, so radio delay doesn't change
# the rhythm. Each edge arrives twice; the bridge drops the copy.

import time
import struct
import sys
import board
import digitalio
import supervisor
import wifi
import espnow

PROTO = 2
CHANNEL = 6
MAGIC = 0xA5           # the Firmware tab sets this; MAGIC <n> changes it live
NODE_ID = 1            # key to listen to, 0 = any; NODE <n> changes it live
MSG_EDGE = 0x50
MSG_STATE = 0x51
BROADCAST = b"\xff\xff\xff\xff\xff\xff"
IDLE_MS = 3000         # the key sends a heartbeat every second; 3 s of nothing = gone

def now_ms():
    return time.monotonic_ns() // 1_000_000 & 0xFFFFFFFF

def emit(obj):
    import json
    sys.stdout.write(json.dumps(obj, separators=(",", ":")))
    sys.stdout.write("\n")

# ---- onboard LED mirrors the remote key ----
try:
    led = digitalio.DigitalInOut(board.LED)
    led.direction = digitalio.Direction.OUTPUT
except Exception:
    led = None

def show(on):
    if led:
        led.value = on

# ---- radio: pin the channel, listen for broadcasts ----
wifi.radio.enabled = True
try:
    wifi.radio.start_ap(ssid="morse-br", channel=CHANNEL)
except Exception as ex:
    print("warning: could not pin channel", CHANNEL, "-", ex)
e = espnow.ESPNow(buffer_size=1024)
e.peers.append(espnow.Peer(mac=BROADCAST, channel=CHANNEL))

def cfg(t="cfg"):
    o = {"t": t, "magic": MAGIC, "node": NODE_ID}
    if t == "hello":
        o.update({"role": "bridge", "proto": PROTO, "mode": "wireless"})
    emit(o)

cfg("hello")

def command(text):
    global MAGIC, NODE_ID, last_seq
    parts = text.split()
    try:
        if len(parts) == 2 and parts[0].upper() in ("MAGIC", "NODE"):
            n = int(parts[1], 0)
            if not 0 <= n <= 255:
                raise ValueError
            if parts[0].upper() == "MAGIC":
                MAGIC = n
            else:
                NODE_ID = n
            last_seq = None
            cfg()
        elif len(parts) == 1 and parts[0].upper() == "CFG?":
            cfg()
        else:
            emit({"t": "error", "msg": "commands: MAGIC <0-255> | NODE <0-255> | CFG?"})
    except ValueError:
        emit({"t": "error", "msg": "value must be 0-255"})

last_rx = now_ms()
idle_sent = False
last_seq = None        # sequence number of the last edge passed on
key_down = False       # what the page was last told
ignored = 0
lost = 0
next_stats = time.monotonic() + 2
line = ""

while True:
    p = e.read()
    if p is not None:
        msg = bytes(p.msg)
        ok = (len(msg) >= 11 and msg[0] == MAGIC and msg[3] in (MSG_EDGE, MSG_STATE)
              and (NODE_ID == 0 or msg[2] == NODE_ID))
        if not ok:
            ignored += 1
        else:
            _m, _v, node, kind, down, seq, ms = struct.unpack_from("<BBBBBHI", msg, 0)
            down = down != 0
            last_rx = now_ms()
            idle_sent = False
            if kind == MSG_EDGE and seq != last_seq:
                if last_seq is not None:
                    d = (seq - last_seq) & 0xFFFF
                    if 1 < d < 1000:
                        lost += d - 1          # edges that never arrived (a key reboot resets seq)
                last_seq = seq
                key_down = down
                show(down)
                emit({"t": "edge", "down": down, "ms": ms, "seq": seq})
            elif kind == MSG_STATE and down != key_down:
                # An edge we never got: the heartbeat says the key is really up (or down).
                last_seq = seq
                key_down = down
                show(down)
                emit({"t": "edge", "down": down, "ms": ms, "seq": seq, "late": True})
    else:
        # Heartbeat after a quiet spell so the page can tell quiet from dead.
        if (now_ms() - last_rx) > IDLE_MS and not idle_sent:
            emit({"t": "idle", "ms": now_ms()})
            idle_sent = True
            if key_down:
                key_down = False
                show(False)
        if time.monotonic() >= next_stats:
            next_stats = time.monotonic() + 2
            emit({"t": "stats", "ignored": ignored, "lost": lost, "overflow": e.read_failure})
        while supervisor.runtime.serial_bytes_available:
            c = sys.stdin.read(1)
            if c in "\r\n":
                if line.strip():
                    command(line.strip())
                line = ""
            elif len(line) < 80:
                line += c
        time.sleep(0.002)
