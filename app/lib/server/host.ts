/**
 * Whether this server is Blueprint on an SSH host (scripts/remote/blueprintd.ts sets the token). There
 * nothing leaves the host but what the host's own Claude Code and git send, as its owner set them up:
 * no Blueprint credit, run reports, feedback, update checks or images from the web.
 */
export const onRemoteHost = () => !!process.env.BLUEPRINT_REMOTE_TOKEN;
