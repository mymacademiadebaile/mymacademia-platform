import { v2 as cloudinary } from "cloudinary";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmCollectionProofUpload, signCollectionProofUpload } from "./cloudinary";

vi.mock("../config/env", () => ({
  env: {
    CLOUDINARY_CLOUD_NAME: "test-cloud",
    CLOUDINARY_API_KEY: "test-key",
    CLOUDINARY_API_SECRET: "test-secret"
  }
}));

afterEach(() => vi.restoreAllMocks());

describe("direct collection proof uploads", () => {
  it("signs a unique authenticated asset and keeps an accepted PDF private", async () => {
    const ticket = signCollectionProofUpload("org", "collection");
    const publicId = ticket.params.public_id;
    expect(ticket.params).toMatchObject({ type: "authenticated", overwrite: "false" });
    expect(signCollectionProofUpload("org", "collection").params.public_id).not.toBe(publicId);

    const resource = vi.spyOn(cloudinary.api, "resource").mockResolvedValue({
      public_id: publicId, resource_type: "image", type: "authenticated", format: "pdf", bytes: 5 * 1024 * 1024
    });
    await expect(confirmCollectionProofUpload("org", "collection", publicId)).resolves.toEqual({
      publicId, format: "pdf", resourceType: "image"
    });
    expect(resource).toHaveBeenCalledWith(publicId, { resource_type: "image", type: "authenticated" });
    resource.mockClear();
    await expect(confirmCollectionProofUpload("other", "collection", publicId)).rejects.toMatchObject({ code: "INVALID_PROOF" });
    await expect(confirmCollectionProofUpload("org", "other", publicId)).rejects.toMatchObject({ code: "INVALID_PROOF" });
    expect(resource).not.toHaveBeenCalled();
  });

  it("refuses an oversized attachment reported by Cloudinary", async () => {
    const publicId = signCollectionProofUpload("org", "collection").params.public_id;
    vi.spyOn(cloudinary.api, "resource").mockResolvedValue({
      public_id: publicId, resource_type: "image", type: "authenticated", format: "pdf", bytes: 5 * 1024 * 1024 + 1
    });
    const destroy = vi.spyOn(cloudinary.uploader, "destroy").mockResolvedValue({ result: "ok" });
    await expect(confirmCollectionProofUpload("org", "collection", publicId)).rejects.toMatchObject({ code: "INVALID_PROOF" });
    expect(destroy).toHaveBeenCalledWith(publicId, { resource_type: "image", type: "authenticated" });
  });
});
