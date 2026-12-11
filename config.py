ALS_SAMPLE_TRACKER_URL = "https://sample-tracker.dataportal.als.lbl.gov"
ALS_SAMPLE_TRACKER_USER = "alsadmin"

GIWAXS_CONFIG = {
    "sample_prefix": "GWBAR",
    "name_format": "GWBAR{:06d}",
    "sample_type": "giwaxs bar",
    "beamline": "7-3-3",
    "proposal": "DD-00839",
    "default_esaf": "DD-00839-003",
    "scan_type": "GIWAXS",
    "scan_type_slug": "7-3-3-giwaxs_for_10k",  # was "7-3-3-giwaxs"
    "num_positions": 11,
    "default_offset_mm": 32.5,
    "default_wafer_width_mm": 15.0,
    "default_incidence_angle": "1.0",
    "default_sample_parameters": {
        "measurement_spots": "1",
        "exposure_time": "auto",
        "exposure_max": "5",
        "image_type": "single",
    },
}

RGA_CONFIG = {
    "sample_prefix": "RGA",
    "name_format": "RGA{:06d}",
    "sample_type": "rga carrier",
    "beamline": "12-0-1-2",
    "proposal": "PRT-00417",
    "default_esaf": "PRT-00417-001",
    "scan_type": "RGA",
    "scan_type_slug": "12-0-1-2-rga",
    "num_positions": 36,
    "default_shutter_open_s": 150,
    "default_mass_range_amu": 300,
}

RGA_POSITIONS = [f"{row}{col}" for row in "ABCDEF" for col in range(1, 7)]

COORDS_FILE = "coords_36sample.txt"

# BARCODE PRINTING
# The print page's dropdown is populated live from crucible-api's GET /print/printers
# (routes/shared.py::list_printers()), so there is no local allowlist of printer names here
# anymore — a static list just went stale against the real fleet.
PRINT_CONFIG = {
    "printer_topic_prefix": "crucible-printer",
    # A batch is published synchronously, so max_batch * print_delay_s is the worst-case
    # request duration. Keep the product well under any proxy timeout.
    "max_batch": 100,
    "print_delay_s": 0.1,
}

# B30 SPUTTER CONFIG (AJA + Lesker)
TARGET_MATERIAL_OPTIONS = [
    "", "Ag", "Al", "Al2O3", "Au", "Bi2O3", "BVO", "C", "Co", "Co3O4", "Cr", "Cu",
    "CuAlO2", "Fe", "Ga2O3", "Gd", "Ge", "In", "Ir", "ITO", "Mn", "Nb", "Ni",
    "Ni75Mo25", "Ni85Mo15", "Pd", "Pt", "Ru", "Sb", "SiO2", "Sn", "SnO2",
    "SrTiO3", "Ta", "Ta2O5", "Ti", "V", "W", "Zn", "Zr", "Other"
]

POWER_SOURCE_OPTIONS = [
    "RF 1-1", "RF 1-2", "RF 1-3", "RF 2-1", "RF 2-2", "RF 2-3",
    "DC 1", "DC 2", "DC 3", "DC 4", "Pulsed DC", "Other"
]

# Fields shown on the upload form. To add/remove fields, edit this list.
# Each entry: {"key": used in Crucible metadata, "label": shown to user, "type": html input type}
SPUTTER_DATASET_FIELDS = [
        {"key": "01_co_deposition_enabled", "label": "Enable Co-Deposition", "type": "checkbox"},
        {"key": "02_second_gas_enabled", "label": "Enable Second Gas", "type": "checkbox"},
        {"key": "03_gas1",       "label": "Gas 1",          "type": "select",  "options": ["Ar", "N2", "O2", "Other"]},
        {"key": "04_gas1_pc",       "label": "Gas 1 (%)",          "type": "number", "default": 100},
        {"key": "05_gas2",       "label": "Gas 2",          "type": "select",  "options": ["", "Ar", "N2", "O2", "Other"]},
        {"key": "06_gas2_pc",       "label": "Gas 2 (%)",          "type": "number", "default": ""},
        {"key": "07_pressure_mTorr", "label": "Deposition pressure (mTorr)", "type": "number", "default": 3},
        {"key": "08_substrates_temperature_C",        "label": "Substrate temperature (C)",             "type": "number", "default": 25},
        {"key": "09_target_material",           "label": "Target material",                "type": "select",  "options": TARGET_MATERIAL_OPTIONS},
        {"key": "10_power_source",           "label": "Power source",                "type": "select",  "options": POWER_SOURCE_OPTIONS},
        {"key": "11_power_W",        "label": "Power (W)",             "type": "number", "default": 150},
        {"key": "12_DC_voltage_V",          "label": "DC voltage (V)",               "type": "number"},
        {"key": "13_target_material_2", "label": "Target material 2", "type": "select", "options": TARGET_MATERIAL_OPTIONS},
        {"key": "14_power_source_2", "label": "Power source 2", "type": "select", "options": POWER_SOURCE_OPTIONS},
        {"key": "15_power_W_2", "label": "Power 2 (W)", "type": "number"},
        {"key": "16_DC_voltage_V_2", "label": "DC voltage 2 (V)", "type": "number"},
        {"key": "17_rate_A_s_1", "label": "Dep. rate Material 1 (Å/s)", "type": "number"},
        {"key": "18_rate_A_s_2", "label": "Dep. rate Material 2 (Å/s)", "type": "number"},
        {"key": "19_rate_A_s", "label": "Deposition rate (Å/s)",      "type": "number"},
        {"key": "20_layer_thickness_nm", "label": "Layer Thickness (nm)",      "type": "number"},
        {"key": "21_deposition_time_s",        "label": "Deposition time (s)",             "type": "number"},
        {"key": "23_deposition_purpose", "label": "Deposition purpose", "type": "select", "options": ["", "Target cleaning", "Sample cleaning", "Adhesion layer", "Catalyst layer", "Contact layer"]},
        {"key": "22_comment",          "label": "Comment",               "type": "text"},
]

# One entry per sputter tool. Each tool gets its own page, session, rate-index cache and
# Crucible instrument, but they all run the same code in routes/b30_sputter.py.
#
# The tools share SPUTTER_DATASET_FIELDS today. When one tool's form needs to diverge,
# give that tool its own list here — nothing outside this file has to change.
# Adding a third tool: add an entry here and one register_blueprint line in app.py.
SPUTTER_TOOLS = {
    "aja": {
        "url_prefix": "/b30-aja-sputter",
        "nav_label": "B30 AJA Sputter",
        "page_title": "B30 - AJA Sputter Tool Data Entry and Logbook",
        "card_description": "Look up or create samples by barcode and upload AJA sputtering deposition parameters to Crucible.",
        "instrument_mfid": "0tfn1vtxesrdn000waaft9ntrg",  # b30 - aja sputter tool (prod MFID)
        "calibration_sample_id": "0tgfny1b35rwd000x35nr7a9d8",
        "logbook_load": True,  # "Load" button that copies a logbook run into the entry form
        "printer_name": "crucible-printer/b30-113",
        "dataset_type": "Sputtering Parameters",
        "measurement": "Sputtering",
        "dataset_fields": SPUTTER_DATASET_FIELDS,
    },
    "kjlesker": {
        "url_prefix": "/b30-kjlesker-sputter",
        "nav_label": "B30 KJLesker Sputter",
        "page_title": "B30 - KJLesker Sputter Tool Data Entry and Logbook",
        "card_description": "Look up or create samples by barcode and upload KJLesker sputtering deposition parameters to Crucible.",
        "instrument_mfid": "0tkvnt23hdz2b000hd0gbjj3g0",  # b30 - kjlesker sputter tool (prod MFID)
        "calibration_sample_id": "",  # TODO: Crucible ID of the KJLesker calibration sample
        "printer_name": "crucible-printer/b30-113",
        "dataset_type": "Sputtering Parameters",
        "measurement": "Sputtering",
        "dataset_fields": SPUTTER_DATASET_FIELDS,
    },
}

# B30 EBEAM CONFIG
EBEAM_TARGET_MATERIAL_OPTIONS = [
    "", "Ag", "Al", "Au", "Cr", "Cu", "Ge", "Ni", "Pd", "Pt", "Sn", "Ti", "TiO2"
]

# Unlike the sputter app there is a single e-beam tool, so this config names one instrument
# directly instead of carrying a "tools" dict. There is no calibration sample either, so no
# deposition-rate autofill — the rate is typed in from the crystal monitor.
B30_EBEAM_CONFIG = {
    "dataset_type": "E-beam Evaporation Parameters",
    "measurement": "E-beam Evaporation",
    "instrument_mfid": "0tkvnttwxntbz000bzd7s875j0",  # b30 - ebeam evaporator (prod MFID)
    "printer_name": "crucible-printer/b30-113",
    # Fields shown on the upload form. To add/remove fields, edit this list.
    # Each entry: {"key": used in Crucible metadata, "label": shown to user, "type": html input type}
    "dataset_fields": [
        {"key": "01_target_material",           "label": "Target material",            "type": "select", "options": EBEAM_TARGET_MATERIAL_OPTIONS},
        {"key": "02_power_W",                   "label": "Power (W)",                  "type": "number"},
        {"key": "03_rate_A_s",                  "label": "Deposition rate (Å/s)",      "type": "number"},
        {"key": "04_base_pressure_mTorr",       "label": "Base pressure (mTorr)",      "type": "number"},
        {"key": "05_deposition_pressure_mTorr", "label": "Deposition pressure (mTorr)", "type": "number"},
        {"key": "07_layer_thickness_nm",        "label": "Layer Thickness (nm)",       "type": "number"},
        {"key": "06_comment",                   "label": "Comment",                    "type": "text"},
    ],
}

# B30 SEM CONFIG
B30_SEM_CONFIG = {
    "dataset_label": "SEM",  # dataset names: <timestamp>_SEM_on_<sample>
    "dataset_type": "SEM Images",
    "instrument_mfid": "0tkadnh6g9zys00089c7g5ycmg",  # b30 - FEI SEM (prod MFID)
    "measurement": "Scanning electron microscope",
    "printer_name": "crucible-printer/b30-122",
    # Fields shown on the upload form. To add/remove fields, edit this list.
    # Each entry: {"key": used in Crucible metadata, "label": shown to user, "type": html input type}
    "dataset_fields": [
        #SEM parameters -> are they saved in the file(s)?
        {"key": "images_saved",       "label": "Images Saved?",          "type": "checkbox"},
        {"key": "vacuum_level",       "label": "Vacuum Level",          "type": "select",  "options": ["High", "Low", "ESEM"]},
        {"key": "spot_size", "label": "Spot Size", "type": "number"},
        {"key": "high_voltage_V", "label": "High Voltage (V)", "type": "number"},
        {"key": "emission_current_A", "label": "Emission Current (A)", "type": "number"},
        {"key": "chamber_pressure_Torr", "label": "Chamber Pressure (Torr)", "type": "number"},
        {"key": "edx_used",       "label": "Edx Used?",          "type": "checkbox"},
        #EDX parameters -> are they saved in the file(s)?
        {"key": "primary_energy_keV", "label": "Primary Energy (keV)", "type": "number"},
        {"key": "comment",          "label": "Comment",               "type": "text"},
    ],
}

# B30 RAMAN CONFIG (Horiba LabRAM, LabSpec 6 .ngs single spectra)
# Field keys and number/string types match crucible-ingestion's HoribaNgsIngestor, which fills
# in anything left empty; values entered here win over ingested ones.
B30_RAMAN_CONFIG = {
    "dataset_label": "Raman",  # dataset names: <timestamp>_Raman_on_<sample> (or <timestamp>_Raman_<file> without sample)
    "dataset_type": "Raman Spectrum",
    "instrument_mfid": "0tqp46b2ess53000qg1b1t4scm",  # B30 - Horiba Labram Raman (prod MFID)
    "measurement": "Raman spectroscopy",
    "printer_name": "crucible-printer/b30-122",
    "ingestion_class": "HoribaNgsIngestor",
    "sample_optional": True,
    "dataset_fields": [
        {"key": "laser_wavelength_nm", "label": "Laser (nm)", "type": "number", "as_number": True},
        {"key": "exposure_time_s", "label": "Exposure (s)", "type": "number", "as_number": True},
        {"key": "accumulation", "label": "Accumulation", "type": "text"},
        {"key": "grating", "label": "Grating", "type": "text"},
        {"key": "objective", "label": "Objective", "type": "text"},
        {"key": "raman_shift_range_cm-1", "label": "Raman shift range (1/cm)", "type": "range"},
        {"key": "comment", "label": "Comment", "type": "text"},
    ],
}

# B30 XPS CONFIG (Kratos Axis Ultra / Vision .kal spectra)
# Field keys and number/string types match crucible-ingestion's KratosXpsIngestor, which fills
# in anything left empty; values entered here win over ingested ones.
B30_XPS_CONFIG = {
    "dataset_label": "XPS",  # dataset names: <timestamp>_XPS_on_<sample> (or <timestamp>_XPS_<file> without sample)
    "dataset_type": "XPS Spectrum",
    "instrument_mfid": "0tqx1eq8b5t8h000y3zm23mwmw",  # B30 XPS (prod MFID)
    "measurement": "XPS",
    "printer_name": "crucible-printer/b30-122",
    "ingestion_class": "KratosXpsIngestor",
    "sample_optional": True,
    "dataset_fields": [
        {"key": "anode_material", "label": "Anode material", "type": "text"},
        {"key": "photon_energy_eV", "label": "Photon energy (eV)", "type": "number", "as_number": True},
        {"key": "anode_voltage_V", "label": "Anode voltage (V)", "type": "number", "as_number": True},
        {"key": "emission_current_A", "label": "Emission current (A)", "type": "number", "as_number": True},
        {"key": "stage_position_name", "label": "Stage position", "type": "text"},
        {"key": "technique", "label": "Technique", "type": "text"},
        {"key": "comment", "label": "Comment", "type": "text"},
    ],
}

# ELECTROCHEMISTRY SAMPLES (tools/electrolyte)
# Sample types created next to electrolytes. Each becomes a sample of `sample_type` plus a record
# dataset (`<sample_type> record`) holding the fields below; "description" goes on the sample
# itself. Field types: text, textarea, number (stored as a number), date (YYYY-MM-DD), select
# (`options` as [value, label]). `file_groups` upload into the record dataset, one folder each; `file_help` is shown above them, `file_accept` (optional) limits the file picker.
# Fields follow the first GC-EC design; scientists will review them after release.
EC_SAMPLE_TYPES = {
    "cell_design": {
        "label": "Cell Design",
        "sample_type": "cell design",
        "name_placeholder": "e.g. CO2RR_flow_cell_v1",
        "fields": [
            {"key": "cell_type", "label": "Cell Type", "type": "select", "required": True,
             "options": [["coin_cell", "Coin cell"], ["flow_cell", "Flow cell"], ["h_cell", "H-cell"],
                         ["electrolyzer", "Electrolyzer"], ["custom", "Custom"]]},
            {"key": "active_area_cm2", "label": "Active Area (cm²)", "type": "number", "placeholder": "e.g. 5.0"},
        ],
        "file_groups": [
            {"key": "anode_endplate", "label": "Anode Endplate"},
            {"key": "cathode_endplate", "label": "Cathode Endplate"},
            {"key": "gaskets", "label": "Gaskets"},
            {"key": "electrodes", "label": "Electrodes"},
            {"key": "other", "label": "Other Files"},
        ],
        "file_help": "Any file type is accepted. Original CAD files (e.g. .sldprt, .sldasm) and exported "
                     "formats (e.g. .stl, .step) are both welcome, as are drawings and photos.",
    },
    "membrane": {
        "label": "Membrane",
        "sample_type": "membrane",
        "name_placeholder": "e.g. Nafion_117_lot42",
        "fields": [
            {"key": "membrane_type", "label": "Membrane Type", "type": "text", "required": True,
             "placeholder": "e.g. Nafion 117, Sustainion X37"},
            {"key": "supplier", "label": "Supplier", "type": "text", "placeholder": "e.g. Fuel Cell Store, Dioxide Materials"},
            {"key": "thickness_um", "label": "Thickness (μm)", "type": "number", "placeholder": "e.g. 183"},
            {"key": "acquisition_date", "label": "Acquisition Date", "type": "date"},
            {"key": "date_package_opened", "label": "Date Package First Opened", "type": "date"},
            {"key": "purchase_order_number", "label": "Purchase Order Number", "type": "text", "placeholder": "e.g. PO-12345"},
            {"key": "batch_number", "label": "Batch / Lot Number", "type": "text", "placeholder": "e.g. LOT-ABC-001"},
            {"key": "storage_method", "label": "Storage Method", "type": "text",
             "placeholder": "e.g. dry, sealed bag, refrigerated"},
            {"key": "pretreatment_method", "label": "Pretreatment Method", "type": "text",
             "placeholder": "e.g. boiled in 0.5 M H2SO4, then DI water"},
        ],
    },
    "reference_electrode": {
        "label": "Reference Electrode",
        "sample_type": "reference electrode",
        "name_placeholder": "e.g. AgAgCl_3M_KCl_01",
        "fields": [
            {"key": "electrode_type", "label": "Electrode Type", "type": "select", "required": True,
             "options": [["Ag/AgCl", "Ag/AgCl"], ["RHE", "RHE (Reversible Hydrogen)"], ["SCE", "SCE (Saturated Calomel)"],
                         ["Hg/HgO", "Hg/HgO"], ["NHE", "NHE (Normal Hydrogen)"], ["Custom", "Custom"]]},
            {"key": "serial_number", "label": "Serial Number", "type": "text", "placeholder": "e.g. RE-001"},
            {"key": "potential_V_vs_SHE", "label": "Potential (V vs SHE)", "type": "number", "placeholder": "e.g. 0.197"},
            {"key": "date_first_used", "label": "Date First Used", "type": "date"},
            {"key": "storage_solution", "label": "Storage Solution", "type": "text",
             "placeholder": "e.g. 3 M KCl, saturated KCl"},
            {"key": "filling_solution", "label": "Filling Solution", "type": "text", "placeholder": "e.g. 3 M KCl"},
        ],
    },
}

# TEM SESSION UPLOADERS (B67 m3-Microscope + NCEM TEMs)
TEM_ACCEPTABLE_FILE_TYPES = [
    ".bcf",
    ".bmp",
    ".csv",
    ".dm3",
    ".dm4",
    ".emd",
    ".h5",
    ".jpeg",
    ".mrc",
    ".mtd",
    ".png",
    ".ser",
    ".tif",
    ".txt",
    ".xls",
]

TEM_SESSION_TOOLS = {
    "m3_microscope": {
        "division": "b67",
        "order": 290,
        "url_prefix": "/m3-microscope",
        "nav_label": "Imaging - m3-Microscope",
        "card_title": "Imaging - m3-Microscope",
        "card_description": "Upload m3-Microscope session folders and link child datasets to Crucible.",
        "instrument_id": "m3-microscope",
        "instrument_mfid": "0tmz7kb6qdwfs000cyevpp43vc",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "team05": {
        "division": "ncem",
        "order": 300,
        "url_prefix": "/team05",
        "nav_label": "TEAM 0.5",
        "card_title": "TEAM 0.5",
        "card_description": "Upload TEAM 0.5 TEM session folders and link child datasets to Crucible.",
        "instrument_id": "team05",
        "instrument_mfid": "0szb5en16nxdk000dcd8a1wt2w",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "team1": {
        "division": "ncem",
        "order": 310,
        "url_prefix": "/team1",
        "nav_label": "TEAM I",
        "card_title": "TEAM I",
        "card_description": "Upload TEAM I TEM session folders and link child datasets to Crucible.",
        "instrument_id": "team01",
        "instrument_mfid": "0tbrbfgg2sstf000jk1bwhcvw8",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "themis": {
        "division": "ncem",
        "order": 320,
        "url_prefix": "/themis",
        "nav_label": "ThemIS",
        "card_title": "ThemIS",
        "card_description": "Upload ThemIS TEM session folders and link child datasets to Crucible.",
        "instrument_id": "themis",
        "instrument_mfid": "0t6k7ms7r5zak000bwynwcfacr",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "titanx": {
        "division": "ncem",
        "order": 330,
        "url_prefix": "/titanx",
        "nav_label": "TitanX",
        "card_title": "TitanX",
        "card_description": "Upload TitanX TEM session folders and link child datasets to Crucible.",
        "instrument_id": "titanx",
        "instrument_mfid": "0sh6zrzxhnz8k000k7pwq0s2t8",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "f200": {
        "division": "ncem",
        "order": 340,
        "url_prefix": "/f200",
        "nav_label": "F200",
        "card_title": "F200",
        "card_description": "Upload F200 TEM session folders and link child datasets to Crucible.",
        "instrument_id": "f200",
        "instrument_mfid": "0tkkpbc07sv6z000x7b2f1bgs0",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
    "spectre": {
        "division": "ncem",
        "order": 350,
        "url_prefix": "/spectre",
        "nav_label": "Spectre",
        "card_title": "Spectre",
        "card_description": "Upload Spectre TEM session folders and link child datasets to Crucible.",
        "instrument_id": "spectre",
        "instrument_mfid": "0tf06pwcg9ymf00014jzj3rzs8",
        "ingestor": "",
        "default_printer": "",
        "acceptable_file_types": TEM_ACCEPTABLE_FILE_TYPES,
    },
}

# HOME PAGE AND NAVIGATION
# The home page lists divisions; each division page lists its tools. The nav is built from
# the same data. A division without tools is hidden. create_app() validates this at startup.
DIVISIONS = [
    {"key": "als", "label": "ALS", "description": "Advanced Light Source beamline samples: GIWAXS bars and RGA carriers."},
    {"key": "b30", "label": "B30", "description": "Building 30 deposition, spectroscopy, microscopy, electrochemistry, electrolyte and data entry tools."},
    {"key": "b67", "label": "B67", "description": "Building 67 synthesis, fabrication, microscopy and SpinBot tools."},
    {"key": "ncem", "label": "NCEM", "badge": "Test Mode", "description": "National Center for Electron Microscopy session upload tools."},
]