import type { Material } from "../utils/api/contract";
import type { JournalDocument } from "../utils/api/journal";

type GuideMetadata = Pick<Material, "material_id" | "title" | "description" | "audience" | "catalog_section"> & {
  source: string;
  published_revision: number;
  published_source_sha256: string;
};

// The demo reads the checked-in guides directly. A frontend-only checkout can omit docs.
const [catalog] = Object.values(import.meta.glob<Record<"overview" | "tracker", GuideMetadata>>("../../../docs/user-guides/catalog.json", { eager: true, import: "default" }));
const journals = import.meta.glob<JournalDocument>("../../../docs/user-guides/journal/{overview,tracker}.json", { eager: true, import: "default" });

export const demoParticipantGuides: Material[] = catalog ? [catalog.overview, catalog.tracker].flatMap(guide => {
  const document = journals[`../../../docs/user-guides/${guide.source}`];
  if (!document) return [];

  const imageIds = document.sections.flatMap(section => section.blocks.flatMap(block => block.type === "image" ? [block.file_id] : []));
  if (document.cover?.kind === "image") imageIds.push(document.cover.file_id);
  return [{
    material_id: guide.material_id,
    title: guide.title,
    description: guide.description,
    audience: guide.audience,
    catalog_section: guide.catalog_section,
    kind: "general",
    owner_block_id: null,
    original_link: null,
    revision: guide.published_revision,
    capabilities: [],
    published_content: {
      format: "journal-v1",
      body: JSON.stringify(document),
      render: {
        schema_version: 2,
        policy_version: 1,
        source_hash: guide.published_source_sha256,
        document,
        legacy: [],
        diagnostics: [],
        file_ids: imageIds,
        image_file_ids: imageIds,
      },
    },
  }];
}) : [];
