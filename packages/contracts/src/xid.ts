import { z } from "zod";

/** MIG-0636 SA-098. JSON transport of CURRENT FormData[x_user_id]. */
export const SetActiveXBodySchema = z.object({
  x_user_id: z.string().max(512),
});

export const XIdWriteResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
  reason: z.string().optional(),
  iconUrl: z.string().optional(),
});

export type XIdWriteResult = z.infer<typeof XIdWriteResultSchema>;

/** MIG-0636 U05 / SA-102: JSON transport of CURRENT updateXIdProfile FormData.
 * Optional x_user_id matches path :xUserId when supplied.
 */
export const UpdateXIdProfileBodySchema = z.object({
  x_user_id: z.string().max(256).optional(),
  x_name: z.string().max(512).optional(),
  profile_text: z.string().max(8192).optional(),
  portfolio_contact: z.string().max(4096).optional(),
  youtube_channel_url: z.string().max(2048).optional(),
  other_social_links: z.string().max(16384).optional(),
});

/** MIG-0636 U05 / SA-103: CURRENT requires an exact "DELETE <normalized X ID>" confirmation. */
export const DeleteLinkedXIdBodySchema = z.object({
  x_user_id: z.string().max(256).optional(),
  confirm: z.string().max(256),
});

/** MIG-0636 U05 / SA-104: icon_url is a candidate selector, not an arbitrary external URL.
 * The route rechecks the linked and approved identity and the
 * server-side icon candidate list before any write.
 */
export const SetXIdIconBodySchema = z.object({
  x_user_id: z.string().max(256).optional(),
  icon_url: z.string().max(2048),
});

export type UpdateXIdProfileBody = z.infer<typeof UpdateXIdProfileBodySchema>;
export type DeleteLinkedXIdBody = z.infer<typeof DeleteLinkedXIdBodySchema>;
export type SetXIdIconBody = z.infer<typeof SetXIdIconBodySchema>;
