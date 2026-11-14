export const imageGenerationTool = {
  type: "function",
  name: "generate_image",
  description:
    "Generate or edit an image. Use gif for a simple looping animation, describing the motion " +
    "and loop in the prompt. For edits, set num_last_images_to_include to the smallest number " +
    "of recent conversation images needed, up to 5. Omit it for a new image. Use still images " +
    "as edit inputs, not GIFs. Generated images are attached to the reply automatically.",
  strict: false,
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Complete image or animation prompt." },
      gif: {
        type: "object",
        description: "Request a looping GIF. Use {} for defaults: 9 frames, 200 ms per frame.",
        properties: {
          frame_count: { type: "integer", minimum: 2, maximum: 16 },
          frame_duration_ms: { type: "integer", minimum: 20, maximum: 2000 }
        },
        additionalProperties: false
      },
      transparent_background: { type: "boolean" },
      num_last_images_to_include: { type: "integer", minimum: 1, maximum: 5 }
    },
    required: ["prompt"],
    additionalProperties: false
  }
};

export async function executeImageGeneration(rawArgs, input, callId, {
  model = "gpt-image-2.6-sunburst", request, onImage
}) {
  let args;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return { output: "Error: invalid JSON image arguments" };
  }
  if (typeof args?.prompt !== "string" || !args.prompt.trim()) {
    return { output: "Error: prompt must be a nonempty string" };
  }
  if (args.transparent_background !== undefined && typeof args.transparent_background !== "boolean") {
    return { output: "Error: transparent_background must be a boolean" };
  }
  const gif = args.gif;
  if (gif !== undefined && (gif === null || typeof gif !== "object" || Array.isArray(gif))) {
    return { output: "Error: gif must be an object" };
  }
  for (const [field, min, max] of [["frame_count", 2, 16], ["frame_duration_ms", 20, 2000]]) {
    const value = gif?.[field];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      return { output: `Error: ${field} must be an integer between ${min} and ${max}` };
    }
  }

  const body = {
    prompt: args.prompt.trim(),
    model,
    quality: "auto",
    size: "auto",
    background: args.transparent_background ? "transparent" : "opaque"
  };
  if (gif !== undefined) {
    body.output_format = "gif";
    if (gif.frame_count !== undefined) body.frame_count = gif.frame_count;
    if (gif.frame_duration_ms !== undefined) body.frame_duration_ms = gif.frame_duration_ms;
  }

  const count = args.num_last_images_to_include;
  if (count !== undefined) {
    if (!Number.isInteger(count) || count < 1 || count > 5) {
      return { output: "Error: num_last_images_to_include must be an integer between 1 and 5" };
    }
    const images = [];
    for (let i = input.length - 1; i >= 0 && images.length < count; i--) {
      const content = input[i].type === "function_call_output" ? input[i].output : input[i].content;
      if (!Array.isArray(content)) continue;
      for (let j = content.length - 1; j >= 0 && images.length < count; j--) {
        if (content[j].type === "input_image") images.unshift({ image_url: content[j].image_url });
      }
    }
    if (images.length < count) {
      return { output: `Error: requested ${count} images, but only ${images.length} are available` };
    }
    if (images.some((image) => /^data:image\/gif;/i.test(image.image_url))) {
      return { output: "Error: GIF edit inputs are unsupported; ask for a still image reference" };
    }
    body.images = images;
  }

  let response;
  try {
    response = await request(body.images ? "images/edits" : "images/generations", body);
  } catch (error) {
    return { output: `Error: image generation failed: ${error.message}` };
  }
  const result = response?.data?.[0]?.b64_json;
  if (typeof result !== "string" || !result) {
    return { output: "Error: image generation returned no image data" };
  }
  const buffer = Buffer.from(result, "base64");
  if (buffer.length === 0) {
    return { output: "Error: image generation returned invalid image data" };
  }
  const header = buffer.toString("ascii", 0, 6);
  const format = header === "GIF87a" || header === "GIF89a" ? "gif" : "png";
  try {
    await onImage?.(buffer, { id: callId, revisedPrompt: body.prompt, format });
  } catch {
    return { output: "Error: failed to deliver the generated image" };
  }
  return {
    output: [
      { type: "input_image", image_url: `data:image/${format};base64,${buffer.toString("base64")}` },
      { type: "input_text", text: "Image generated and queued for delivery. Do not embed it again in the reply." }
    ]
  };
}
