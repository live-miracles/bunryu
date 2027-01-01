// Which link each SRT leg of a poll is, for what is kept about it between polls. A link is
// followed by its source IP, not its port, which changes when the sender reconnects. Legs that
// share an IP (two uplinks behind one NAT) are numbered apart: a connection keeps its number
// while it lasts and a new one takes the lowest free one, so a leg that comes back gets the
// history it left.

export interface LegLink {
  ip: string;
  port: number;
  link: number;
}

interface NumberedLeg<T> {
  leg: T;
  link: number;
  // What the link's counters and history are kept under.
  key: string;
}

export function numberLegs<T extends { ip: string; port: number }>(
  previous: Iterable<LegLink>,
  legs: readonly T[],
): NumberedLeg<T>[] {
  const held = new Map(
    [...previous].map(({ ip, port, link }) => [`${ip}:${port}`, link]),
  );
  const linkOf = (leg: T) => held.get(`${leg.ip}:${leg.port}`);
  const taken = new Set(legs.map((leg) => `${leg.ip} ${linkOf(leg)}`));
  return legs.map((leg) => {
    let link = linkOf(leg);
    if (link === undefined) {
      link = 1;
      while (taken.has(`${leg.ip} ${link}`)) link += 1;
      taken.add(`${leg.ip} ${link}`);
    }
    return { leg, link, key: `${leg.ip} ${link}` };
  });
}
