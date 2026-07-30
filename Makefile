UUID        = ramguard@obs1d1an.tech
INSTALL_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SCHEMA      = schemas/org.gnome.shell.extensions.ramguard.gschema.xml
SOURCES     = extension.js prefs.js stylesheet.css metadata.json

.PHONY: all schemas link install uninstall enable disable pack clean

all: schemas

schemas: schemas/gschemas.compiled

schemas/gschemas.compiled: $(SCHEMA)
	glib-compile-schemas schemas/

# Development install: the shell reads straight out of this directory, so an
# edit here is the installed extension. Still needs a re-login to take effect.
link: schemas
	rm -rf $(INSTALL_DIR)
	ln -s $(CURDIR) $(INSTALL_DIR)
	@echo "linked $(INSTALL_DIR) -> $(CURDIR)"

# Plain install: a copy, independent of this checkout.
install: schemas
	rm -rf $(INSTALL_DIR)
	mkdir -p $(INSTALL_DIR)/schemas
	cp $(SOURCES) $(INSTALL_DIR)/
	cp $(SCHEMA) schemas/gschemas.compiled $(INSTALL_DIR)/schemas/
	@echo "installed to $(INSTALL_DIR)"

uninstall:
	rm -rf $(INSTALL_DIR)

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

pack: schemas
	gnome-extensions pack --force --schema=$(SCHEMA) .

clean:
	rm -f schemas/gschemas.compiled *.shell-extension.zip
