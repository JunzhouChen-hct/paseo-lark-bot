import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { BotCenterSurface } from "./client/BotCenter.tsx";

// The bot runs entirely host-side; the client contributes a standalone
// management screen with a sidebar entry, like team-work's admin screens.
const SCREEN_ID = "lark-bot-sessions";

function SidebarEntry({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="MessageCircle"
      label="lark-bot"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const stops = [
    client.addScreen({ id: SCREEN_ID, title: "lark-bot", Component: BotCenterSurface }),
    client.addSidebarHeaderItem({ id: SCREEN_ID, title: "lark-bot", Component: SidebarEntry }),
    client.addCommandCenterItem({
      id: "open-lark-bot-sessions",
      title: "打开 lark-bot",
      icon: "MessageCircle",
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN_ID });
      },
    }),
  ];
  return () => {
    for (const stop of stops.reverse()) stop();
  };
}
