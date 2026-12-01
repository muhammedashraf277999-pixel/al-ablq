-- Migration 022: the Developer Studio may switch features (e.g. Master Node) on a company's current subscription.
GRANT UPDATE (features) ON subscriptions TO folio_platform;
