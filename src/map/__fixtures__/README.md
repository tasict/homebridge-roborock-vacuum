# Map test fixtures

## `v1/`

Real V1 map payloads (RRMap format, decrypted and decompressed) from Roborock
S5 and S6 robots. They come from the [Valetudo](https://github.com/Hypfer/Valetudo)
project (`backend/test/lib/robots/roborock/res/map/`), Apache License 2.0,
by Hypfer and the Valetudo contributors, by way of python-roborock's test
data. File names are lower-cased; the content is unchanged.

| File                                                   | Robot and firmware | Contents                                                         |
| ------------------------------------------------------ | ------------------ | ---------------------------------------------------------------- |
| `s5_fw1886_with_forbidden_zones_and_virtual_walls.bin` | S5, fw 1886        | No-go zone, virtual wall, currently cleaned zone                 |
| `s5_fw1886_with_goto_target.bin`                       | S5, fw 1886        | Go-to target and predicted path                                  |
| `s5_fw2008_with_segments.bin`                          | S5, fw 2008        | Two rooms, dock and robot headings, a 933-point path             |
| `s6_fw2652_with_active_segment_and_no_mop_zone.bin`    | S6, fw 2652        | Six rooms, one selected for cleaning, no-go and no-mopping zones |

## `q10/`

Q10 (protocol B01, `roborock.vacuum.ss07`) map and cleaning-path packets from
[python-roborock](https://github.com/Python-roborock/python-roborock)'s test
data (`tests/map/testdata/`), Apache License 2.0.

| File                        | Contents                                                   |
| --------------------------- | ---------------------------------------------------------- |
| `b01_q10_map.bin`           | An 8 x 6 current-map packet with two rooms                 |
| `b01_q10_trace.bin`         | A trace packet with a heading and no points (robot docked) |
| `b01_q10_trace_session.bin` | A 14-point trace captured on a corridor run                |
| `b01_q10_trace_multi.bin`   | A synthetic 3-point trace                                  |
