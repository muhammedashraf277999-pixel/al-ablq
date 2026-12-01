# Incident Response Guide

Statuses: DETECTED → INVESTIGATING → IDENTIFIED → MITIGATING → MONITORING → RESOLVED → CLOSED (CLOSED needs root cause, recovery steps and prevention filled in).

1. **Open** an incident (Health → Incidents, or "Open incident" on an alert). Severity: info / minor / major / critical.
2. **Write what you see** on the timeline (kind note/action). Times are recorded automatically.
3. **Contain** with the smallest safe action (pause e-mail, retry failed e-mail, unlock a user).
4. **Tell users**: Health → Announcements (type `disruption`, audience all or specific companies).
5. **Resolve**, announce `restored`, keep MONITORING for the agreed time.
6. **Close** with root cause, recovery steps, prevention.

## Escalation (edit the contacts for your team)
L1 platform owner → L2 engineer on call → L3 database/infra specialist. Escalate when: data may be lost, security breach suspected, or no improvement in 30 minutes.

## Severity guide
critical = everyone down or data at risk · major = a feature or many companies down · minor = one company or degraded · info = watch.
