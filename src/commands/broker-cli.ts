import { routeVariables, type BrokerRoute, type RunRoute } from "../broker.js";
import { BrokerHome, type KeyOpener } from "../broker-home.js";
import { brokerUnsupported } from "../broker-sandbox.js";
import type { PeerController } from "../console.js";
import type { PeerConfig } from "../options.js";
import { referenceText } from "../refs.js";
import { describeVersion } from "../version.js";
import { openFound, setup } from "./secret-cli.js";
import { locateAll } from "./secret-refs.js";

/**
 * cns run DEVICE --broker (docs/adr/0032-brokering-a-key-to-another-device.md), on the device that
 * runs cns run and holds the keys: each route's secret found before anything connects, the device
 * asked whether it has the broker, and the run's BrokerHome, which opens a key for each request
 * that passes and for nothing else.
 */

/** The first release with --broker, which the device must run. */
export const BROKER_SINCE = "2.40.0";

/**
 * Find each route's secret here, without opening it, and say how to open it once a request
 * passed: a reference that does not resolve stops the run with exit status 2, as for --env. The
 * routes' variables must not be among those --secret and --env set.
 */
export async function prepareBroker(config: PeerConfig): Promise<KeyOpener> {
  const routes = config.broker!;
  const { variables, baseUrls } = routeVariables(routes);
  const given = Object.keys(config.env ?? {});
  const twice = [...variables, ...baseUrls].find((name) => given.includes(name));
  if (twice) throw new Error(`${twice} is set by --broker and by --secret, --env or --env-file; give it once.`);
  const identity = await setup();
  const found = locateAll(identity, routes.map((route) => ({ ref: route.secret, from: `--broker ${route.name}` })), "Nothing was started.");
  return (route: RunRoute) => openFound(identity, found.get(referenceText(route.route.secret))!, { purpose: "broker" });
}

/**
 * The run's broker at home, once the device said it has one; refuses, starting nothing, a device
 * on a cns from before --broker or on a system where its listener cannot tell who connects.
 */
export async function startBroker(routes: readonly BrokerRoute[], openKey: KeyOpener, controller: Pick<PeerController, "info">, id: string, device: string): Promise<BrokerHome> {
  const info = await controller.info(id);
  if (!(Array.isArray(info.features) && info.features.includes("broker"))) {
    throw new Error(`${device} runs ${describeVersion(info.version)}, from before --broker, so nothing was started there. Update cns on ${device} to ${BROKER_SINCE} or later.`);
  }
  const unsupported = brokerUnsupported(info.platform, device);
  if (unsupported) throw new Error(unsupported);
  return new BrokerHome(routes, openKey);
}
