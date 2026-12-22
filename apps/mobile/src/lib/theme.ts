// The native screens (first connect, server down, share) are drawn on the
// frame itself: the same ink the web app puts around every page, so the
// launch screen, these and the app read as one thing. There is no cyan here
// on purpose. In Relay that colour only ever means "your turn".
export const C = {
  bg: "#101318",
  surface: "#1b1f26",
  border: "#3a404b",
  text: "#f4f5f6",
  muted: "#a3a9b3",
  bad: "#ff8583",
  on: "#101318",
};

// Embedded by the expo-font plugin in app.json.
export const display = { fontFamily: "Funnel Display", fontWeight: "600" } as const;
export const sans = { fontFamily: "Funnel Sans", fontWeight: "400" } as const;
export const strong = { fontFamily: "Funnel Sans", fontWeight: "600" } as const;
