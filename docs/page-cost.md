# What a page costs on WebGL 2

`coding-tooling performance page <folder | address>` opens a built page in Chromium and says what it asks of WebGL 2: how many shader programs it builds until it is ready, how many triangles and draws a frame has after that, and which models they belong to. With `--against` it does the same with a second page, such as the base branch's build, and says what got heavier.

```sh
coding-tooling performance page web/dist \
  --against ../base/web/dist \
  --query '?renderer=webgl2&track=1' \
  --ready 'JSON.parse(window.game ?? "null")?.preparing === null'
```

| Option      |                                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--against` | another folder or address to compare with, opened in the same way                                                                     |
| `--query`   | what comes after the address, for example the scene to look at                                                                        |
| `--press`   | the name of a button to press on the way to the scene, such as `"New game"`. It may be given several times                            |
| `--ready`   | an expression that is true in the page once it is ready. Without one, a page is ready when for three seconds it built no program more |
| `--timeout` | how many seconds a page may take, 300 if nothing is said                                                                              |
| `--json`    | the whole report, with every model                                                                                                    |

The files that the page loads give the models their names: glTF files, also inside `.tar` and `.tar.gz` archives, where the manifest of an asset-tooling kit is read. A model is recognised by the number of elements it is drawn with, so two models of the same number cannot be told apart; the report then says how many others it could be. What the page makes itself, or has inside its scripts or its WebAssembly, has no name.

## What to trust

- **Programs, triangles and draws** are counted, not timed. They hardly change from run to run, so two builds can be compared by them. A program that is built once more costs seconds where there is no graphics card, and a model is counted once for every shadow and reflection it is drawn into.
- **Times** are those of this machine, drawn on the processor as GitHub's runners do. They are there to inform. They are no verdict, and never a frame rate a player would see: [ADR 0002](adr/0002-controlled-performance-runner.md) says where comparable times come from.

The command sets no limit and fails only when the page does. It counts WebGL 2 and not WebGPU. To look into a single frame call by call, use [Spector.js](https://github.com/BabylonJS/Spector.js).

It needs Playwright's Chromium: `bunx playwright-core install chromium`.
