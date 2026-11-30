// Tests never reach the relay built into cns: a test that needs a relay starts its own
// and points cns at it with CNS_RELAY. This also overrides a CNS_RELAY from a local .env.
process.env.CNS_RELAY = "off";
// Nor do they ask GitHub for the latest release: a test that needs one serves it with CNS_RELEASES.
process.env.CNS_RELEASES = "off";
// Nor do they run as a mesh bot unless a test sets CNS_TOKEN itself.
delete process.env.CNS_TOKEN;
// Nor do they print in color, even when run on a terminal: a test that checks color sets FORCE_COLOR itself.
process.env.NO_COLOR = "1";
delete process.env.FORCE_COLOR;
