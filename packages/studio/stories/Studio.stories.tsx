import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent } from "storybook/test";
import Overview from "../src/views/OverviewView";
import Sql from "../src/views/SqlExplorerView";
import Search from "../src/views/SearchPlaygroundView";
import Blobs from "../src/views/BlobExplorerView";
import Sessions from "../src/views/SessionsAuditView";
import { overview } from "./fixtures";
import "../src/index.css";

const meta = {
  title: "Studio",
  parameters: { layout: "fullscreen" },
  decorators: [Story => <main className="min-h-screen bg-[#0c0e10] p-5 text-sm text-zinc-100"><Story /></main>],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const props = { overview, allowWrite: false, refresh() {} };

export const ResourceThresholds: Story = { render: () => <Overview {...props} /> };
export const Empty: Story = {
  render: () => <Overview {...props} overview={{ ...overview, counts: { memories: 0, chunks: 0, blobs: 0, sessions: 0 },
    disk: { dbBytes: 0, walBytes: 0, blobsBytes: 0 }, namespaces: [], budgets: [] }} />,
};
export const Loading: Story = { render: () => <Overview {...props} overview={undefined} /> };

function Retry() {
  const [failed, setFailed] = useState(true);
  return <Overview {...props} error={failed ? "Studio request failed (HTTP 503)." : undefined}
    refresh={() => setFailed(false)} />;
}
export const Unavailable: Story = { render: () => <Retry /> };

export const WideTable: Story = {
  render: () => <Sql {...props} />,
  async play({ canvas }) {
    const schema = await canvas.findByText("memories");
    await userEvent.click(schema);
    await userEvent.click(canvas.getByRole("button", { name: "Load SELECT query" }));
    await userEvent.click(schema);
    await userEvent.click(canvas.getByRole("button", { name: "Run query" }));
    await canvas.findByRole("columnheader", { name: "updated_at" });
  },
};
export const MissingEmbeddings: Story = {
  render: () => <Search {...props} />,
  async play({ canvas }) {
    await userEvent.type(canvas.getByRole("searchbox"), "Atlas");
    await canvas.findByText("Atlas itinerary");
  },
};
export const BlobPreview: Story = {
  render: () => <Blobs {...props} />,
  async play({ canvas }) {
    await userEvent.click(await canvas.findByRole("button", { name: "itinerary.json" }));
    await canvas.findByText(/"project": "Atlas"/);
  },
};
export const DisconnectedFork: Story = { render: () => <Sessions /> };
