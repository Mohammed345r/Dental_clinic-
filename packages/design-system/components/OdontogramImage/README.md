Clinic web app: the full tooth chart, drawn on a real occlusal image of both jaws (`assets/Odontogram/jaw-occlusal.jpg`). English version: `components/OdontogramImageEn`.

**Layout.** Header with the patient, last visit and title; the tooth-details panel and the colour key on the start side; the jaw image in the main area with the jaw switch (upper, both, lower) on top and the move pad (up, down, left, right, centre) and zoom in or out in the top corner; a bottom bar with the general note, the change log, print, revert to saved, and save. Below 900px the panels become a bottom sheet and the move pad sits at the bottom of the image.

**Moving the image.** The image only moves up, down, left and right (drag, the move pad, or the arrow keys on the focused image) and zooms with the buttons or +/−; it never rotates. Its centre cannot leave the stage. The upper and lower switch frames that jaw and fades the other one.

**Teeth.** 28 teeth, FDI, patient's right on the viewer's left; never mirrored for RTL. Each tooth has its own traced outline: hover outlines it, a tap selects it (`primary` outline, glow and a filled number tag), and a second tap on the selected tooth picks the surface under the pointer. Surfaces follow the arch: buccal outward, lingual or palatal inward, mesial towards the midline. Third molars (18, 28, 38, 48) are not in the image but stay in the tooth picker.

**Statuses.** Each status in the list has its tooth icon (`assets/Odontogram/st-*.png`) and a radio. Filling (amalgam grey that keeps the tooth's shading) and cosmetic (pink tint) are per surface; root canal (violet tint, dashed outline, canal dots), crown (gold), temporary crown (grey) and extraction (gum colour, red ✕) cover the whole tooth; healthy clears.

**Saving.** Save and revert are disabled until something changes; save shows a spinner, then a success or error toast. Print outputs the chart image with its statuses and a table of every tooth that is not healthy. Patient and chart are labelled development data and save to the browser only.
