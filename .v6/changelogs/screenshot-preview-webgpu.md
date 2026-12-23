## Screenshot preview

- Fixed a WebGPU image read error when opening the screenshot panel or refreshing the preview during a slow draw.
- Reopening the panel now waits for any previous preview to finish before drawing the next one.
- Saving a state thumbnail while opening the screenshot panel keeps both images at their requested sizes.
