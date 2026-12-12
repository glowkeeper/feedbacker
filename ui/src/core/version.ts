/** Feedbacker's version (semantic versioning; see CHANGELOG.md). The app and the proxy share it. */

import pkg from "../../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
