# Protocol — morse-key-demo

Two parts: the **serial format** (line-JSON over USB) that the page reads,
and the **5-byte edge packet** the wireless key sends to the bridge over
ESP-NOW. The board reports **edges** (key down / key up), not samples; all
timing is done on the page.

## Link

- USB serial (native USB Serial/JTAG on the XIAO C3), **115200 baud, 8N1**.
- The key board only prints. The bridge prints and accepts a few one-line
  commands (below); the key board ignores anything sent to it.
- In wireless mode both boards pin **Wi-Fi channel 6**. If pinning fails a
  board prints a `warning: could not pin channel …` line (not JSON).

## Magic byte and key ID (wireless only)

Every frame the key board sends starts with the kit's **magic byte** (default
`0xA5`) and carries its **key ID** in byte 2 (default 1). The Firmware tab
writes both into each board's `MAGIC = …` / `NODE_ID = …` lines. The bridge
only listens to frames that match; the rest are counted in `stats.ignored`.
It is a "is this frame ours?" check, not security.

## Page → bridge commands

```
MAGIC <0-255>     listen for frames whose byte 0 is this
NODE <0-255>      ... and whose byte 2 is this; 0 = any key
CFG?              repeat the current settings (a `cfg` line)
```

A board that was already running when the page connects never sends its
`hello`, so the page sends `MAGIC`, `NODE` and `CFG?` right after connecting.
A bridge answers with `cfg`; a key board ignores them.

## Board → page: line-JSON

One compact JSON object per line, newline-terminated. The page parses each line
and **ignores unknown `t` values and extra keys**. Partial lines are buffered
until the newline arrives; lines that aren't valid JSON are skipped.

### `hello`
```json
{"t":"hello","role":"bridge","proto":2,"mode":"wireless","magic":165,"node":1}
{"t":"hello","role":"key","proto":2,"mode":"wired","magic":165,"node":1}
```
`role` says which firmware file the board is running; the page's mode badge
follows it. A key board plugged into the laptop is the wired setup; the same
board on a USB bank sends the same edges over the air to a bridge. A `hello`
means the board just booted and its clock restarted, so the page resets its
decoder.

### `edge` — a key transition
```json
{"t":"edge","down":true,"ms":12345}
{"t":"edge","down":true,"ms":12345,"seq":7}
{"t":"edge","down":false,"ms":13010,"seq":8,"late":true}
```
- `down` — true on key press, false on release. The board's onboard LED mirrors it.
- `ms` — the **key board's** clock at the edge, in both setups. Over the air it
  travels in the packet, so radio delay doesn't change the rhythm.
- `seq` — (bridge only) the key's edge counter.
- `late` — (bridge only) the edge itself was lost on the air; the key's
  once-a-second heartbeat showed the key in the other state. `ms` is then the
  heartbeat's time, not the edge's.

All timing (dit vs dah, letter and word gaps) is computed **on the page**, not
the firmware. See `js/decoder.js`.

### `idle` — (bridge only) the key has gone quiet
```json
{"t":"idle","ms":12345}
```
The key sends a heartbeat every second even when nobody is keying, so 3 s with
no frame at all means the key board is off, out of range or on another magic
byte / key ID. The page shows "key not heard", and releases the key if it was
down.

### `cfg` — (bridge only) answer to MAGIC / NODE / CFG?
```json
{"t":"cfg","magic":165,"node":1}
```

### `stats` — (bridge only) every 2 s
```json
{"t":"stats","ignored":0,"lost":0,"overflow":0}
```
- `ignored` — frames with another magic byte, key ID or type.
- `lost` — edges that never arrived (both copies lost), from gaps in `seq`.
- `overflow` — frames dropped because the bridge's receive buffer was full.

## Over-the-air payload (wireless key → bridge)

Little-endian, 11 bytes (`struct` format `<BBBBBHI`):

| Off | Len | Field      | Notes                                              |
|-----|-----|------------|----------------------------------------------------|
| 0   | 1   | `magic`    | kit magic byte, default 0xA5                       |
| 1   | 1   | `version`  | 0x02 (v0.3; 0x01 was a 5-byte packet with no seq or time) |
| 2   | 1   | `node_id`  | key ID, default 1                                  |
| 3   | 1   | `msg_type` | **0x50** edge · **0x51** heartbeat (current state) |
| 4   | 1   | `down`     | 1 = pressed, 0 = released                          |
| 5   | 2   | `seq`      | u16 edge counter; a heartbeat repeats the last one |
| 7   | 4   | `ms`       | u32 the key board's clock, ms since boot           |

Each edge is sent **twice** back to back; the bridge passes on the first copy
it gets and drops the other (same `seq`). A heartbeat goes out once a second
with no edge in between. No CRC — ESP-NOW frames are hardware CRC-checked.

## Decoding (on the page)

Relative to the tunable **dit** length (standard Morse: dot 1, dash 3, gap
between symbols 1, between letters 3, between words 7):
- press < 2 dits → dot (`.`), ≥ 2 dits → dash (`-`)
- release gap ≥ 2 dits → end of letter; ≥ 5 dits → word space

The thresholds sit halfway between the standard lengths, so a human key works
without perfect rhythm. The **⌨ Keyboard key** button feeds the same decoder
from the spacebar, so no board is needed.

## Installing (the Firmware tab)

Not part of the demo protocol — this is how the page gets `code.py` onto a
board. Same port, 115200 8N1 (the C3's USB-JTAG/serial ignores the rate).
It is CircuitPython's raw REPL, the exchange Thonny and mpremote use:

| step | page sends | expects |
|---|---|---|
| interrupt | `\r\x03\x03` (up to 4×, with `\r` and `\x02` fallbacks) | `>>> ` |
| enter raw | `\r\x01` | `raw REPL; CTRL-B to exit\r\n>` |
| exec | code in 128-byte chunks, 8 ms apart, then `\x04` | `OK` · stdout · `\x04` · stderr · `\x04` · `>` |
| exit raw | `\r\x02` | `>>> ` |
| soft reboot | `\x04` at the friendly prompt | boot output until a `{"t":"hello"` line (15 s max) |

The page sends `firmware/key/code.py` or `firmware/bridge/code.py`, whichever
role was clicked, with its `MAGIC = …` and `NODE_ID = …` lines set to the
page's values. The write is `f=open('code.py','wb')`, then one `f.write(b'…')` per 384-byte
chunk, `f.close()`, then the board prints `os.stat` size and `binascii.crc32`
of the file read back in 512-byte pieces. Both must match what was sent.

A bare board (no REPL answers) gets CircuitPython first through
`flasher/` — the ROM bootloader protocol, handled by esptool-js.
