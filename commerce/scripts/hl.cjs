const { resolve } = require("node:path")

const projectDirectory = resolve(__dirname, "..")
const args = process.argv.slice(2)
const built = args[0] === "--built"
if (built) args.shift()

process.chdir(built ? resolve(projectDirectory, ".medusa/server") : projectDirectory)
if (args[0] === "seed") args.splice(0, 1, "exec", built ? "./src/scripts/seed.js" : "./src/scripts/seed.ts")
const cli = require.resolve("@medusajs/cli/cli")
process.argv = [process.execPath, cli, ...args]
require(cli)
